import React, { createContext, useContext, useEffect, useState } from 'react';
import { io } from 'socket.io-client';
import { useAuth } from './AuthContext';
const API_URL = process.env.REACT_APP_API_URL || "http://localhost:3001";

const SocketContext = createContext({ socket: null, onlineUsers: new Set(), lastSeenMap: {} });

export const useSocket = () => useContext(SocketContext);

export const SocketProvider = ({ children }) => {
  const { token, user } = useAuth();
  const userId = user?._id;
  const [socket, setSocket] = useState(null);
  const [onlineUsers, setOnlineUsers] = useState(new Set());
  // userId -> ISO timestamp of when they went offline (live updates)
  const [lastSeenMap, setLastSeenMap] = useState({});

  useEffect(() => {
    if (!token || !userId) return;

    const newSocket = io(`${API_URL}`, {
      auth: { token }
    });

    setSocket(newSocket);

    // Full snapshot of who is online, sent by the server on every (re)connect
    newSocket.on('online-users', ({ userIds }) => {
      setOnlineUsers(new Set((userIds || []).map(String)));
    });

    newSocket.on('user-online', ({ userId: id }) => {
      setOnlineUsers(prev => {
        const next = new Set(prev);
        next.add(String(id));
        return next;
      });
    });

    newSocket.on('user-offline', ({ userId: id, lastSeen }) => {
      setOnlineUsers(prev => {
        const next = new Set(prev);
        next.delete(String(id));
        return next;
      });
      setLastSeenMap(prev => ({ ...prev, [String(id)]: lastSeen || new Date().toISOString() }));
    });

    newSocket.on('disconnect', () => {
      setOnlineUsers(new Set());
    });

    return () => {
      newSocket.disconnect();
      setSocket(null);
      setOnlineUsers(new Set());
    };
  }, [token, userId]);

  const value = {
    socket,
    onlineUsers,
    lastSeenMap
  };

  return (
    <SocketContext.Provider value={value}>
      {children}
    </SocketContext.Provider>
  );
};
