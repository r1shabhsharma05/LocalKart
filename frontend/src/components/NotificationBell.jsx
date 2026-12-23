import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import api from '../api/axios';
import { useAuth } from '../context/AuthContext';

const timeAgo = (date) => {
  const minutes = Math.floor((Date.now() - new Date(date).getTime()) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
};

export default function NotificationBell() {
  const { user } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [notifications, setNotifications] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [error, setError] = useState('');
  const wrapRef = useRef(null);

  const load = useCallback(async () => {
    try {
      const response = await api.get('/notifications');
      setNotifications(response.data.notifications || []);
      setUnreadCount(response.data.unreadCount || 0);
      setError('');
    } catch {
      // A failed bell must never break the nav; keep the last count.
    }
  }, []);

  useEffect(() => {
    if (!user) {
      setNotifications([]);
      setUnreadCount(0);
      return undefined;
    }
    load();
    const interval = window.setInterval(load, 30000);
    window.addEventListener('focus', load);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', load);
    };
  }, [user, location.pathname, load]);

  useEffect(() => {
    setOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    const close = (event) => {
      if (event.key === 'Escape' || (event.type === 'pointerdown' && !wrapRef.current?.contains(event.target))) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', close);
    };
  }, []);

  if (!user) return null;

  const openNotification = async (notification) => {
    setOpen(false);
    if (!notification.read) {
      setNotifications((current) => current.map((item) => (
        item._id === notification._id ? { ...item, read: true } : item
      )));
      setUnreadCount((count) => Math.max(0, count - 1));
      try {
        await api.post(`/notifications/${notification._id}/read`);
      } catch {
        load();
      }
    }
    navigate(notification.link || '/dashboard');
  };

  const markAllRead = async () => {
    setNotifications((current) => current.map((item) => ({ ...item, read: true })));
    setUnreadCount(0);
    try {
      await api.post('/notifications/read-all');
    } catch {
      setError('Could not mark all as read.');
      load();
    }
  };

  return (
    <div className="notification-wrap" ref={wrapRef}>
      <button
        className="notification-trigger"
        type="button"
        aria-label={unreadCount ? `Notifications, ${unreadCount} unread` : 'Notifications'}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => {
          setOpen((value) => !value);
          if (!open) load();
        }}
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
        </svg>
        {unreadCount > 0 && (
          <span className="notification-badge" aria-hidden="true">
            {unreadCount > 9 ? '9+' : unreadCount}
          </span>
        )}
      </button>
      {open && (
        <div className="notification-dropdown" role="menu" aria-label="Notifications">
          <div className="notification-header">
            <strong>Notifications</strong>
            {unreadCount > 0 && (
              <button className="text-link" type="button" onClick={markAllRead}>
                Mark all read
              </button>
            )}
          </div>
          {error && <p className="profile-menu-error" role="alert">{error}</p>}
          {notifications.length === 0 ? (
            <p className="notification-empty">Nothing yet. Purchase requests, sales, reviews and messages will show up here.</p>
          ) : (
            <ul className="notification-list">
              {notifications.map((notification) => (
                <li key={notification._id}>
                  <button
                    className={`notification-item ${notification.read ? '' : 'unread'}`}
                    type="button"
                    onClick={() => openNotification(notification)}
                  >
                    <span className="notification-title">{notification.title}</span>
                    {notification.body && <span className="notification-body">{notification.body}</span>}
                    <span className="notification-time">{timeAgo(notification.createdAt)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
