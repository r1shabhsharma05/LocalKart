import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import api, { getAssetUrl } from '../api/axios';
import { getSocket } from '../api/socket';
import { useAuth } from '../context/AuthContext';

const getId = (value) => String(value?._id || value?.id || value || '');

export default function MessagesPage() {
  const { productId, otherUserId } = useParams();
  const { user } = useAuth();
  const [messages, setMessages] = useState([]);
  const [product, setProduct] = useState(null);
  const [content, setContent] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [productLoading, setProductLoading] = useState(Boolean(productId));
  const [sending, setSending] = useState(false);
  // Photo share: one image per message, uploaded first, then sent as a
  // URL the server produced (never a raw user-supplied link).
  const [imageFile, setImageFile] = useState(null);
  const [imagePreview, setImagePreview] = useState('');
  const imageInputRef = useRef(null);
  // Live while the socket is connected; the 5s poll below is only the
  // fallback for when the socket drops, until it reconnects.
  const [socketLive, setSocketLive] = useState(false);
  // Pagination: the chat opens on the newest 50; older pages load on
  // demand with "Load older messages".
  const [hasMore, setHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const chatRef = useRef(null);

  // Refreshes (poll fallback / reconnect / after sending) merge into
  // what is already on screen instead of wiping loaded older pages;
  // switching conversations replaces the list.
  const loadedKeyRef = useRef('');
  const loadMessages = useCallback(async () => {
    try {
      const response = await api.get('/messages', {
        params: productId ? { product: productId, ...(otherUserId ? { with: otherUserId } : {}) } : undefined,
      });
      const key = productId ? `${productId}:${otherUserId || ''}` : 'list';
      const replace = loadedKeyRef.current !== key;
      loadedKeyRef.current = key;
      if (replace) {
        setMessages(response.data);
        setHasMore(response.headers['x-has-more'] === 'true');
      } else {
        setMessages((current) => {
          const seen = new Set(current.map((message) => getId(message)));
          const merged = [...current, ...response.data.filter((message) => !seen.has(getId(message)))];
          merged.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
          return merged;
        });
      }
      setError('');
    } catch (requestError) {
      setError(requestError.response?.data?.message || 'Could not load your messages.');
    } finally {
      setLoading(false);
    }
  }, [productId, otherUserId]);

  const loadOlder = useCallback(async () => {
    if (loadingOlder || !hasMore || !messages.length) return;
    const container = chatRef.current;
    const prevHeight = container?.scrollHeight || 0;
    const prevTop = container?.scrollTop || 0;
    setLoadingOlder(true);
    try {
      const response = await api.get('/messages', {
        params: { product: productId, ...(otherUserId ? { with: otherUserId } : {}), before: getId(messages[0]) },
      });
      const older = response.data.filter((message) => !messages.some((current) => getId(current) === getId(message)));
      setMessages((current) => [...older, ...current]);
      setHasMore(response.headers['x-has-more'] === 'true');
      setError('');
      // Prepending shifts everything down — put the scroll back where
      // the user was looking.
      requestAnimationFrame(() => {
        if (container) container.scrollTop = container.scrollHeight - prevHeight + prevTop;
      });
    } catch (requestError) {
      setError(requestError.response?.data?.message || 'Could not load older messages.');
    } finally {
      setLoadingOlder(false);
    }
  }, [loadingOlder, hasMore, messages, productId, otherUserId]);

  useEffect(() => {
    let isCurrent = true;
    const loadProduct = async () => {
      if (!productId) return;
      setProduct(null);
      setProductLoading(true);
      try {
        const response = await api.get(`/products/${productId}`, {
          params: user?.college && !import.meta.env.VITE_CAMPUS_NAME ? { college: user.college } : undefined,
        });
        if (isCurrent) setProduct(response.data);
      } catch (requestError) {
        if (isCurrent) setError(requestError.response?.data?.message || 'Could not load the listing.');
      } finally {
        if (isCurrent) setProductLoading(false);
      }
    };
    loadProduct();
    loadMessages();
    // Live updates replace polling while the socket is up; poll only as
    // a fallback while disconnected, until it reconnects.
    if (socketLive) {
      return () => {
        isCurrent = false;
      };
    }
    const timer = window.setInterval(loadMessages, 5000);

    return () => {
      isCurrent = false;
      window.clearInterval(timer);
    };
  }, [productId, loadMessages, user?.college, socketLive]);

  useEffect(() => {
    if (!user) return undefined;
    const socket = getSocket();
    const onMessage = (incoming) => {
      // Conversation list: any new message means a reload.
      if (!productId) {
        loadMessages();
        return;
      }
      // Open chat: only messages for this listing, deduped by id — the
      // sender's own POST response already appended their message.
      if (getId(incoming.product) !== productId) return;
      setMessages((current) => (
        current.some((message) => getId(message) === getId(incoming))
          ? current
          : [...current, incoming]
      ));
    };
    const onConnect = () => {
      setSocketLive(true);
      loadMessages();
    };
    const onDisconnect = () => setSocketLive(false);
    // The other side read my messages — flip my ticks to read, live.
    const onRead = (payload) => {
      if (!productId || getId(payload.product) !== productId) return;
      setMessages((current) => current.map((message) => (
        getId(message.sender) === getId(user) && getId(message.receiver) === getId(payload.reader)
          ? { ...message, read: true }
          : message
      )));
    };
    socket.on('message:new', onMessage);
    socket.on('message:read', onRead);
    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    if (socket.connected) setSocketLive(true);
    return () => {
      socket.off('message:new', onMessage);
      socket.off('message:read', onRead);
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
    };
  }, [productId, user, loadMessages]);

  const conversations = useMemo(() => {
    const grouped = new Map();
    messages.forEach((message) => {
      const listing = message.product;
      if (!listing) return;
      const key = `${getId(listing)}:${getId(message.sender) === getId(user) ? getId(message.receiver) : getId(message.sender)}`;
      const current = grouped.get(key);
      const person = getId(message.sender) === getId(user) ? message.receiver : message.sender;
      grouped.set(key, { product: listing, person, latest: message });
    });
    return [...grouped.values()].sort((a, b) => new Date(b.latest.createdAt) - new Date(a.latest.createdAt));
  }, [messages, user]);

  const currentUserId = getId(user);
  const isSeller = currentUserId === getId(product?.seller);
  const canReply = !isSeller || messages.length > 0;

  // The other side of this conversation: from the URL, or from the first
  // message once it loads (same derivation as the reply receiver below).
  const otherId = useMemo(() => {
    if (otherUserId) return otherUserId;
    const first = messages[0];
    if (!first) return '';
    return getId(first.sender) === currentUserId ? getId(first.receiver) : getId(first.sender);
  }, [otherUserId, messages, currentUserId]);

  // Read receipts: whenever unread messages from the other side are
  // on screen, mark them read. The key guard stops repeat calls for the
  // same unread set; a new incoming message changes the key.
  const lastMarkedRef = useRef('');
  useEffect(() => {
    if (!productId || !otherId) return undefined;
    const unread = messages.filter((message) => (
      getId(message.sender) === otherId && getId(message.receiver) === currentUserId && !message.read
    ));
    if (!unread.length) return undefined;
    const key = unread.map((message) => getId(message)).sort().join(',');
    if (lastMarkedRef.current === key) return undefined;
    lastMarkedRef.current = key;
    api.post('/messages/read', { product: productId, with: otherId }).catch(() => {});
    return undefined;
  }, [messages, productId, otherId, currentUserId]);

  // Photo picked for the next message: same rules as the server
  // (JPG/PNG/WEBP, 5 MB) so a bad file fails here, before any upload.
  const handleImageSelect = (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 5 * 1024 * 1024) {
      setError('Photos must be JPG, PNG, or WEBP and 5 MB or smaller.');
      return;
    }
    if (imagePreview) window.URL.revokeObjectURL(imagePreview);
    setImageFile(file);
    setImagePreview(window.URL.createObjectURL(file));
    setError('');
  };

  const clearImage = () => {
    if (imagePreview) window.URL.revokeObjectURL(imagePreview);
    setImageFile(null);
    setImagePreview('');
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    const sellerId = getId(product?.seller);
    const previousMessage = messages[0];
    const receiverId = otherUserId || (currentUserId === sellerId
      ? (previousMessage
        ? getId(previousMessage.sender) === currentUserId
          ? getId(previousMessage.receiver)
          : getId(previousMessage.sender)
        : '')
      : sellerId);
    if ((!content.trim() && !imageFile) || !receiverId || sending) return;

    setSending(true);
    setError('');
    try {
      // A photo goes up first; the message then carries only the URL
      // the server just returned for it.
      let imageUrl;
      if (imageFile) {
        const formData = new FormData();
        formData.append('image', imageFile);
        const uploaded = await api.post('/messages/upload', formData, {
          headers: { 'Content-Type': 'multipart/form-data' },
        });
        imageUrl = uploaded.data.url;
      }
      const response = await api.post('/messages', {
        receiver: receiverId,
        product: productId,
        content: content.trim() || undefined,
        image: imageUrl,
      });
      setMessages((current) => [...current, response.data.data]);
      setContent('');
      clearImage();
      await loadMessages();
    } catch (requestError) {
      setError(requestError.response?.data?.message || 'Message could not be sent. Please try again.');
    } finally {
      setSending(false);
    }
  };

  if (loading || (productId && productLoading)) return <div className="empty-state">Loading messages…</div>;

  if (!productId) {
    return (
      <section className="messages-page">
        <div className="messages-heading">
          <div><p className="eyebrow">Buyer and seller chats</p><h1>Your messages</h1></div>
          <Link className="btn btn-light" to="/dashboard">My dashboard</Link>
        </div>
        {error && <p className="form-message error-message">{error}</p>}
        {conversations.length ? (
          <div className="conversation-list">
            {conversations.map(({ product: listing, person, latest }) => (
              <Link className="conversation-row" to={`/messages/${getId(listing)}/${getId(person)}`} key={`${getId(listing)}-${getId(person)}`}>
                <div className="conversation-avatar">{(person?.name || 'S').charAt(0).toUpperCase()}</div>
                <div className="conversation-copy">
                  <strong>{listing.title}</strong>
                  <span>{person?.name || 'Campus student'} · {latest.image && !latest.content ? 'Photo' : latest.content}</span>
                </div>
                <time>{new Date(latest.createdAt).toLocaleDateString()}</time>
              </Link>
            ))}
          </div>
        ) : (
          <div className="empty-state"><h2>No conversations yet</h2><p>Open a listing and message the student selling it.</p><Link className="btn btn-primary" to="/">Browse items</Link></div>
        )}
      </section>
    );
  }

  return (
    <section className="messages-page">
      <div className="messages-heading">
        <div>
          <Link className="back-link" to="/messages">← All messages</Link>
          <p className="eyebrow">Campus marketplace chat</p>
          <h1>{product?.title || 'Listing conversation'}</h1>
        </div>
        {product && <Link className="btn btn-light" to={`/product/${productId}`}>View item · ₹{Number(product.price || 0).toLocaleString('en-IN')}</Link>}
      </div>

      {error && <p className="form-message error-message">{error}</p>}
      <div className="chat-panel">
        <div className="chat-messages" aria-live="polite" ref={chatRef}>
          {productId && hasMore && (
            <button type="button" className="btn btn-light load-older" onClick={loadOlder} disabled={loadingOlder}>
              {loadingOlder ? 'Loading…' : 'Load older messages'}
            </button>
          )}
          {messages.map((message) => {
            const isMine = getId(message.sender) === currentUserId;
            return (
              <div className={`chat-message${isMine ? ' mine' : ''}`} key={message._id}>
                <span>{isMine ? 'You' : message.sender?.name || 'Campus student'}</span>
                {message.image && (
                  <a href={getAssetUrl(message.image)} target="_blank" rel="noreferrer">
                    <img src={getAssetUrl(message.image)} alt="Photo shared in chat" className="chat-image" />
                  </a>
                )}
                {message.content ? <p>{message.content}</p> : null}
                <time>
                  {new Date(message.createdAt).toLocaleString()}
                  {isMine && (
                    <span className={`read-ticks${message.read ? ' read' : ''}`}>
                      {' '}{message.read ? '✓✓' : '✓'}
                    </span>
                  )}
                </time>
              </div>
            );
          })}
          {!messages.length && <p className="chat-empty">Say hello and ask the seller about this item or a campus meetup.</p>}
        </div>

        {product && product.status === 'active' && canReply ? (
          <form className="chat-compose" onSubmit={handleSubmit}>
            <input
              ref={imageInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              onChange={handleImageSelect}
              aria-label="Attach a photo"
              hidden
            />
            <button className="btn btn-light" type="button" onClick={() => imageInputRef.current?.click()} disabled={sending}>
              Add photo
            </button>
            {imagePreview && (
              <span className="chat-image-preview">
                <img src={imagePreview} alt="Photo to send" />
                <button type="button" onClick={clearImage} aria-label="Remove photo">×</button>
              </span>
            )}
            <textarea
              aria-label="Write your message"
              rows="2"
              maxLength="2000"
              placeholder="Ask a question or arrange a meetup…"
              value={content}
              onChange={(event) => setContent(event.target.value)}
            />
            <button className="btn btn-primary" type="submit" disabled={sending || (!content.trim() && !imageFile)}>
              {sending ? 'Sending…' : 'Send message'}
            </button>
          </form>
        ) : <p className="sold-notice chat-sold">This item is no longer available for new messages.</p>}
      </div>
    </section>
  );
}
