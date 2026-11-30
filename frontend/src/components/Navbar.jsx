import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import api from '../api/axios';
import { getSocket } from '../api/socket';

const getId = (value) => String(value?._id || value?.id || value || '');

export default function Navbar() {
  const { user, logout } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [profileOpen, setProfileOpen] = useState(false);
  const [logoutError, setLogoutError] = useState('');
  const [unread, setUnread] = useState(0);
  const profileRef = useRef(null);

  // Unread messages addressed to me. Refetched on login, on every
  // navigation (so reading a chat clears the badge), and whenever the
  // profile menu opens — a failed count must never break the nav.
  const loadUnread = useCallback(async () => {
    try {
      const response = await api.get('/messages/unread-count');
      setUnread(response.data.unread || 0);
    } catch {
      // Keep the last known count.
    }
  }, []);

  useEffect(() => {
    if (!user) {
      setUnread(0);
      return;
    }
    loadUnread();
  }, [user, location.pathname, loadUnread]);

  useEffect(() => {
    if (profileOpen) loadUnread();
  }, [profileOpen, loadUnread]);

  useEffect(() => {
    if (!user) return undefined;
    const socket = getSocket();
    const onMessage = (incoming) => {
      // Only messages addressed to me raise my count — my own sent
      // messages arrive in my room too and must not bump it.
      if (getId(incoming.receiver) === getId(user)) {
        setUnread((count) => count + 1);
      }
    };
    // A read anywhere may concern my unread (e.g. I read on another
    // tab); refetch rather than guess.
    const onRead = () => loadUnread();
    socket.on('message:new', onMessage);
    socket.on('message:read', onRead);
    return () => {
      socket.off('message:new', onMessage);
      socket.off('message:read', onRead);
    };
  }, [user, loadUnread]);

  useEffect(() => {
    setSearch(new URLSearchParams(location.search).get('search') || '');
    setProfileOpen(false);
  }, [location.search]);

  useEffect(() => {
    const closeProfile = (event) => {
      if (event.key === 'Escape' || (event.type === 'pointerdown' && !profileRef.current?.contains(event.target))) {
        setProfileOpen(false);
      }
    };

    document.addEventListener('pointerdown', closeProfile);
    document.addEventListener('keydown', closeProfile);
    return () => {
      document.removeEventListener('pointerdown', closeProfile);
      document.removeEventListener('keydown', closeProfile);
    };
  }, []);

  const handleSearch = (event) => {
    event.preventDefault();
    const query = search.trim();
    const buyPath = user ? '/buy' : '/login?intent=buy&next=%2Fbuy';
    navigate(query && user ? `/buy?search=${encodeURIComponent(query)}` : buyPath);
  };

  const handleLogout = async () => {
    setProfileOpen(false);
    setLogoutError('');
    try {
      await logout();
      navigate('/', { replace: true });
    } catch (error) {
      setLogoutError(error.response?.data?.message || 'Could not sign out. Please try again.');
      setProfileOpen(true);
    }
  };

  const buyPath = user ? '/buy' : '/login?intent=buy&next=%2Fbuy';
  const sellPath = user ? '/sell' : '/login?next=%2Fsell';
  const buyIsActive = location.pathname === '/buy';
  const sellIsActive = location.pathname === '/sell';
  const initials = (user?.name || 'Student')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join('');

  return (
    <nav className="navbar">
      <div className="brand-wrap">
        <div className="brand-badge" aria-hidden="true">L</div>
        <Link to="/" className="brand-name">LocalKart</Link>
      </div>

      <form className="nav-search" role="search" onSubmit={handleSearch}>
        <span aria-hidden="true">⌕</span>
        <input
          type="search"
          aria-label="Search campus listings"
          placeholder="Search books, mobiles, cycles..."
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <button type="submit" aria-label="Search">Search</button>
      </form>

      <div className="nav-actions">
        <Link to={buyPath} className={`btn ${buyIsActive ? 'btn-primary' : 'btn-light'}`}>Buy</Link>
        <Link to={sellPath} className={`btn ${sellIsActive ? 'btn-primary' : 'btn-light'}`}>Sell</Link>
        {user && (
          <div className="profile-menu" ref={profileRef}>
            <button
              className="profile-trigger"
              type="button"
              aria-label="Open profile menu"
              aria-expanded={profileOpen}
              aria-haspopup="menu"
              onClick={() => setProfileOpen((open) => !open)}
            >
              <span className="profile-avatar" aria-hidden="true">{initials}</span>
              {unread > 0 && <span className="profile-unread-dot" aria-hidden="true" />}
            </button>
            {profileOpen && (
              <div className="profile-dropdown" role="menu">
                {logoutError && <p className="profile-menu-error" role="alert">{logoutError}</p>}
                <div className="profile-summary">
                  <span className="profile-avatar profile-avatar-large" aria-hidden="true">{initials}</span>
                  <div>
                    <strong>{user.name}</strong>
                    <span>{user.email}</span>
                    <span>{user.college || 'Campus student'}</span>
                  </div>
                </div>
                <Link role="menuitem" to="/dashboard" onClick={() => setProfileOpen(false)}>My dashboard</Link>
                <Link role="menuitem" to="/messages" onClick={() => setProfileOpen(false)}>
                  Messages
                  {unread > 0 && (
                    <span className="unread-badge" aria-label={`${unread} unread messages`}>
                      {unread > 99 ? '99+' : unread}
                    </span>
                  )}
                </Link>
                <button role="menuitem" type="button" onClick={handleLogout}>Log out</button>
              </div>
            )}
          </div>
        )}
      </div>
    </nav>
  );
}
