const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const dotenv = require('dotenv');
const mongoose = require('mongoose');
const helmet = require('helmet');
const path = require('path');
const jwt = require('jsonwebtoken');

// Route Imports
const authRoutes = require('./routes/authRoutes');
const chatRoutes = require('./routes/chatRoutes');
const userRoutes = require('./routes/userRoutes');

// Model Imports
const User = require('./models/User');
const Message = require('./models/Message');
const Room = require('./models/Room');

dotenv.config();

const app = express();
app.use(helmet({
  crossOriginResourcePolicy: false,
}));
app.set('trust proxy', 1);

// CORS configuration
const defaultAllowedOrigins = [
  'https://vacholink.vercel.app',
  'http://localhost:3000'
];

const allowedOrigins = Array.from(new Set([
  ...defaultAllowedOrigins,
  ...(process.env.CLIENT_URL || '')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean)
]));

const corsOptions = {
  origin: true,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
  optionsSuccessStatus: 204
};

app.use(cors(corsOptions));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Static files for uploads (if needed)
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// MongoDB Connection
const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;

if (!mongoUri) {
  console.error('❌ MongoDB connection string is missing');
  process.exit(1);
}

mongoose.connect(mongoUri)
  .then(() => console.log('✅ MongoDB connected'))
  .catch(err => {
    console.error('❌ MongoDB connection error:', err);
    process.exit(1);
  });

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/users', userRoutes);

// Health check
app.get('/health', (req, res) => {
  res.json({
    success: true,
    message: 'Server is running',
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString()
  });
});

// ========== WEBSOCKET SETUP ==========
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
    methods: ["GET", "POST"],
    credentials: true
  }
});

// Make io available to REST routes (req.app.get('io'))
app.set('io', io);

// Send an event to every participant of a room (all of their tabs/devices),
// whether or not they currently have that chat open.
const emitToParticipants = (room, event, payload) => {
  room.participants.forEach(participantId => {
    io.to(`user:${participantId}`).emit(event, payload);
  });
};

const populateMessage = (id) => Message.findById(id)
  .populate('sender', 'name profilePhoto')
  .populate({
    path: 'replyTo',
    populate: { path: 'sender', select: 'name' }
  });

io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth.token;
    if (!token) return next(new Error('Authentication error'));

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const user = await User.findById(decoded.userId);
    if (!user) return next(new Error('User not found'));

    socket.userId = user._id;
    socket.user = user;
    next();
  } catch (error) {
    next(new Error('Authentication error'));
  }
});

// userId -> number of open sockets (a user can have several tabs/devices)
const onlineUsers = new Map();

io.on('connection', (socket) => {
  const userIdStr = socket.userId.toString();
  console.log('User connected:', userIdStr);

  const connectionCount = (onlineUsers.get(userIdStr) || 0) + 1;
  onlineUsers.set(userIdStr, connectionCount);

  socket.join(`user:${userIdStr}`);

  // Tell the new client who is already online
  socket.emit('online-users', { userIds: [...onlineUsers.keys()] });

  if (connectionCount === 1) {
    User.findByIdAndUpdate(socket.userId, { online: true, lastSeen: new Date() }).exec();
    socket.broadcast.emit('user-online', { userId: userIdStr });
  }

  let currentRoom = null;

  // Returns the room only if this socket's user is a participant
  const findMyRoom = (roomId) => Room.findOne({ _id: roomId, participants: socket.userId });

  socket.on('join-room', async (roomId) => {
    try {
      const room = await findMyRoom(roomId);
      if (!room) return;
      if (currentRoom && currentRoom !== roomId) socket.leave(currentRoom);
      currentRoom = roomId;
      socket.join(roomId);
    } catch (error) {
      console.error('Join room error:', error);
    }
  });

  socket.on('leave-room', () => {
    if (currentRoom) socket.leave(currentRoom);
    currentRoom = null;
  });

  socket.on('send-message', async (data) => {
    try {
      const { roomId, content, type = 'text', mediaUrl, mediaName, replyTo } = data || {};
      if (!roomId || (!content?.trim() && !mediaUrl)) return;

      const room = await findMyRoom(roomId);
      if (!room) return socket.emit('message-error', { error: 'Chat not found' });

      const receiver = room.isGroup
        ? undefined
        : room.participants.find(p => p.toString() !== userIdStr);

      const message = await Message.create({
        sender: socket.userId,
        receiver,
        content: content?.trim() || '',
        type,
        mediaUrl,
        mediaName,
        roomId,
        replyTo: replyTo || null
      });

      const populatedMessage = await populateMessage(message._id);

      room.lastMessage = message._id;
      room.updatedAt = new Date();
      await room.save();

      emitToParticipants(room, 'receive-message', populatedMessage);
    } catch (error) {
      console.error('Send message error:', error);
      socket.emit('message-error', { error: 'Failed to send message' });
    }
  });

  socket.on('edit-message', async (data) => {
    try {
      const { messageId, content } = data || {};
      if (!content?.trim()) return;
      const message = await Message.findById(messageId);
      if (!message || message.deleted || message.sender.toString() !== userIdStr) return;

      message.content = content.trim();
      message.editedAt = new Date();
      await message.save();

      const room = await Room.findById(message.roomId);
      if (!room) return;
      emitToParticipants(room, 'message-edited', await populateMessage(messageId));
    } catch (error) {
      console.error('Edit error:', error);
    }
  });

  socket.on('react-message', async (data) => {
    try {
      const { messageId, emoji } = data || {};
      if (!emoji) return;
      const message = await Message.findById(messageId);
      if (!message || message.deleted) return;
      const room = await findMyRoom(message.roomId);
      if (!room) return;

      const existingIdx = message.reactions.findIndex(
        r => r.userId.toString() === userIdStr && r.emoji === emoji
      );

      if (existingIdx !== -1) {
        message.reactions.splice(existingIdx, 1);
      } else {
        message.reactions = message.reactions.filter(r => r.userId.toString() !== userIdStr);
        message.reactions.push({ emoji, userId: socket.userId, userName: socket.user.name });
      }

      await message.save();
      emitToParticipants(room, 'message-reacted', await populateMessage(messageId));
    } catch (error) {
      console.error('React error:', error);
    }
  });

  socket.on('delete-message', async (data) => {
    try {
      const { messageId } = data || {};
      const message = await Message.findById(messageId);
      if (!message || message.sender.toString() !== userIdStr) return;

      message.deleted = true;
      message.deletedAt = new Date();
      message.reactions = [];
      await message.save();

      const room = await Room.findById(message.roomId);
      if (!room) return;
      emitToParticipants(room, 'message-deleted', { messageId, roomId: message.roomId });
    } catch (error) {
      console.error('Delete error:', error);
    }
  });

  socket.on('typing', (data) => {
    const { roomId, isTyping } = data || {};
    if (!roomId || roomId !== currentRoom) return;
    socket.to(roomId).emit('user-typing', {
      roomId,
      userId: userIdStr,
      userName: socket.user.name,
      isTyping
    });
  });

  // Mark all messages from others in a room as read
  socket.on('mark-read', async (data) => {
    try {
      const { roomId } = data || {};
      if (!roomId) return;
      const room = await findMyRoom(roomId);
      if (!room) return;

      const result = await Message.updateMany(
        { roomId, sender: { $ne: socket.userId }, read: false },
        { read: true, readAt: new Date() }
      );
      if (result.modifiedCount > 0) {
        emitToParticipants(room, 'messages-read', { roomId, readerId: userIdStr });
      }
    } catch (error) {
      console.error('Mark read error:', error);
    }
  });

  socket.on('disconnect', async () => {
    const remaining = (onlineUsers.get(userIdStr) || 1) - 1;
    if (remaining > 0) {
      onlineUsers.set(userIdStr, remaining);
      return;
    }
    onlineUsers.delete(userIdStr);

    const lastSeen = new Date();
    await User.findByIdAndUpdate(socket.userId, { online: false, lastSeen });
    socket.broadcast.emit('user-offline', { userId: userIdStr, lastSeen });
  });
});

// Keep Render Live
const keepRenderLive = () => {
  setInterval(() => {
    const publicUrl = process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
    const client = publicUrl.startsWith('https') ? require('https') : http;
    client.get(`${publicUrl}/health`, (res) => {
      res.on('data', () => { });
    }).on('error', (err) => {
      console.error('Keep-alive failed:', err.message);
    });
  }, 5 * 60 * 1000); // Every 5 minutes
};

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
  keepRenderLive();
});