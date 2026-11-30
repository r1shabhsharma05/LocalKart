const Message = require('../models/Message');
const Product = require('../models/Product');
const User = require('../models/User');
const mongoose = require('mongoose');

const { sameCampus } = require('../utils/campus');
const { sendEmailViaBrevo } = require('../utils/email');
const { cloudinary, hasCloudinaryConfig } = require('../config/cloudinary');

// Only URLs this server's own chat-upload endpoint can produce: the
// local /uploads fallback (a hex filename with a real image extension),
// or this Cloudinary cloud's image URLs. A raw user-supplied URL is
// never trusted as a message image — it could point anywhere.
const isAllowedChatImageUrl = (value) => {
  if (typeof value !== 'string' || !value) return false;
  if (/^\/uploads\/[0-9a-f]{32}\.(jpg|png|webp)$/.test(value)) return true;
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  if (!cloudName) return false;
  return value.startsWith(`https://res.cloudinary.com/${cloudName}/image/upload/`);
};

// POST /api/messages/upload — one chat photo, same rules as listing
// photos: the shared multer config (images only, 5 MB) plus the
// magic-byte check in validateUploadedImages. Mirrors the product
// flow: Cloudinary first (folder localkart/messages), local /uploads
// URL kept when Cloudinary is down or unconfigured.
const uploadChatImage = async (req, res) => {
  try {
    // upload.array('image', 1) + validateUploadedImages: req.files holds
    // the one validated file (magic-byte checked, real extension set).
    const file = (req.files || [])[0];
    if (!file) return res.status(400).json({ message: 'An image file is required' });
    let url = `/uploads/${encodeURIComponent(file.filename)}`;
    if (hasCloudinaryConfig) {
      try {
        const result = await cloudinary.uploader.upload(file.path, { folder: 'localkart/messages' });
        url = result.secure_url;
      } catch (error) {
        console.error('Cloudinary upload failed; retaining the local image:', error.message);
      }
    }
    res.status(201).json({ url });
  } catch (error) {
    console.error('Chat image upload failed:', error);
    res.status(500).json({ message: 'Image upload failed' });
  }
};

// Payload rules for a new message: valid ids, text OR a photo, text
// length, and photos only from this server's own upload endpoint.
// Kept out of sendMessage so its Cognitive Complexity stays under
// Sonar's 15 — returns { text, hasImage } or { error } for a 400.
const validateNewMessage = (body) => {
  const { receiver, product, content, image } = body || {};
  const text = typeof content === 'string' ? content.trim() : '';
  const hasImage = typeof image === 'string' && image.trim().length > 0;
  if (!mongoose.isValidObjectId(receiver) || !mongoose.isValidObjectId(product) || (!text && !hasImage)) {
    return { error: 'Receiver, product and a message or photo are required' };
  }
  if (text.length > 2000) return { error: 'Messages must be 2,000 characters or fewer' };
  if (hasImage && !isAllowedChatImageUrl(image)) return { error: 'Photos must be uploaded through the chat first' };
  return { text, hasImage };
};

// One email per unread conversation, only while the receiver is offline.
// Fail-open by design: any failure here is logged and swallowed — the
// message itself is already created, so the send must still return 201.
const notifyReceiverByEmail = async (io, { senderName, senderId, receiverId, productId, listingTitle, text, hasImage }) => {
  try {
    // Online receivers already got the message over the socket.
    const room = io ? io.sockets.adapter.rooms.get(`user:${receiverId}`) : undefined;
    if (room && room.size > 0) return false;
    // First unread message in this conversation only: after this insert,
    // exactly one unread message from this sender means nothing earlier
    // was waiting, so this is the one email the conversation earns.
    const unread = await Message.countDocuments({
      product: new mongoose.Types.ObjectId(productId),
      sender: new mongoose.Types.ObjectId(senderId),
      receiver: new mongoose.Types.ObjectId(receiverId),
      read: false,
    });
    if (unread !== 1) return false;
    const receiver = await User.findById(receiverId).select('email');
    if (!receiver?.email) return false;
    const frontendOrigin = (process.env.FRONTEND_URL || '').split(',')[0].trim();
    const chatPath = `/messages/${productId}/${senderId}`;
    const chatLink = frontendOrigin ? `${frontendOrigin.replace(/\/$/, '')}${chatPath}` : chatPath;
    const snippet = text ? `"${text.slice(0, 100)}"` : 'They sent you a photo.';
    await sendEmailViaBrevo({
      to: receiver.email,
      subject: 'New message on LocalKart',
      text: `${senderName} sent you a message about "${listingTitle}" on LocalKart.\n\n${snippet}\n\nOpen the chat: ${chatLink}`,
    });
    return true;
  } catch (error) {
    // Strip line breaks: the Brevo error detail can carry server text,
    // and a newline in a log line is a log-injection hole (Sonar S5145).
    console.error('Message email alert failed (message itself was sent):', String(error.message || error).replace(/[\r\n]+/g, ' '));
    return false;
  }
};

const sendMessage = async (req, res) => {
  try {
    const { receiver, product, image } = req.body;
    const validated = validateNewMessage(req.body);
    if (validated.error) return res.status(400).json({ message: validated.error });
    const { text, hasImage } = validated;

    const listing = await Product.findById(product);
    if (!listing) return res.status(404).json({ message: 'Product not found' });

    const senderId = req.user._id.toString();
    const sellerId = listing.seller.toString();
    if (senderId === receiver) {
      return res.status(400).json({ message: 'You cannot message yourself' });
    }

    if (!sameCampus(req.user.college, listing.college)) {
      return res.status(403).json({ message: 'Messaging is limited to your campus marketplace' });
    }

    if (senderId === sellerId) {
      const existingConversation = await Message.exists({
        product,
        $or: [
          { sender: req.user._id, receiver },
          { sender: receiver, receiver: req.user._id },
        ],
      });
      if (!existingConversation) {
        return res.status(403).json({ message: 'Only reply to a student who has contacted you about this listing' });
      }
    } else if (receiver !== sellerId || listing.status !== 'active') {
      return res.status(400).json({ message: 'This listing is not available for new inquiries' });
    }

    const messageRecord = await Message.create({
      sender: req.user._id,
      receiver,
      product,
      content: text || undefined,
      image: hasImage ? image : undefined,
    });

    const populatedMessage = await messageRecord.populate([
      { path: 'sender', select: 'name' },
      { path: 'receiver', select: 'name' },
      { path: 'product', select: 'title price images status' },
    ]);

    // REST created the message; push it live to both sides so the other
    // tab — and the receiver's open chat — updates without polling.
    // No socket server in supertest-only runs: REST still works alone.
    const io = req.app.get('socketIo');
    if (io) {
      io.to(`user:${receiver}`).emit('message:new', populatedMessage);
      io.to(`user:${req.user._id}`).emit('message:new', populatedMessage);
    }

    // Email alert for an offline receiver — one per unread conversation,
    // fail-open: a Brevo failure never breaks the send.
    await notifyReceiverByEmail(io, {
      senderName: populatedMessage.sender.name,
      senderId,
      receiverId: receiver,
      productId: product,
      listingTitle: listing.title,
      text,
      hasImage,
    });

    res.status(201).json({ message: 'Message sent successfully', data: populatedMessage });
  } catch (error) {
    if (error.name === 'CastError') return res.status(400).json({ message: 'Invalid product or user id' });
    console.error('Message sending failed:', error);
    res.status(500).json({ message: 'Message sending failed' });
  }
};

// Cursor pagination params: `limit` (default 50, max 100) + `before`
// (a message _id — only older messages come back). Returns
// { limit, beforeId } or { error } for a 400. Kept out of getMessages
// so that function stays under Sonar's complexity limit.
const parseMessagePage = (query) => {
  let limit = 50;
  if (query.limit !== undefined) {
    limit = Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return { error: 'Limit must be between 1 and 100' };
    }
  }
  let beforeId = null;
  if (query.before) {
    if (!mongoose.isValidObjectId(query.before)) {
      return { error: 'Invalid before cursor' };
    }
    // Cast after validation: the raw query value never reaches a
    // filter, so an operator object cannot be smuggled in.
    beforeId = new mongoose.Types.ObjectId(query.before);
  }
  return { limit, beforeId };
};

const getMessages = async (req, res) => {
  try {
    const filter = {
      $or: [
        { sender: req.user._id },
        { receiver: req.user._id },
      ],
    };
    if (req.query.product && !mongoose.isValidObjectId(req.query.product)) {
      return res.status(400).json({ message: 'Invalid product id' });
    }
    if (req.query.with && !mongoose.isValidObjectId(req.query.with)) {
      return res.status(400).json({ message: 'Invalid conversation participant' });
    }
    // Cast after validation: the raw query values never reach a filter,
    // so an operator object ({"$ne": ...}) cannot be smuggled in.
    if (req.query.product) filter.product = new mongoose.Types.ObjectId(req.query.product);
    if (req.query.with) {
      const otherId = new mongoose.Types.ObjectId(req.query.with);
      filter.$and = [{
        $or: [
          { sender: req.user._id, receiver: otherId },
          { sender: otherId, receiver: req.user._id },
        ],
      }];
    }

    const { limit, beforeId, error } = parseMessagePage(req.query);
    if (error) return res.status(400).json({ message: error });
    const pageFilter = beforeId ? { ...filter, _id: { $lt: beforeId } } : filter;

    // Newest-first from the DB (ObjectIds grow with insertion order),
    // then reversed back to display order.
    const rows = await Message.find(pageFilter)
      .populate('sender', 'name')
      .populate('receiver', 'name')
      .populate('product', 'title price images status seller')
      .sort({ _id: -1 })
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    page.reverse();

    res.set('X-Has-More', hasMore ? 'true' : 'false');
    res.status(200).json(page);
  } catch (error) {
    res.status(error.name === 'CastError' ? 400 : 500).json({
      message: error.name === 'CastError' ? 'Invalid product id' : 'Error fetching messages',
    });
  }
};

const markMessagesRead = async (req, res) => {
  try {
    const { product, with: otherUserId } = req.body;
    if (!mongoose.isValidObjectId(product) || !mongoose.isValidObjectId(otherUserId)) {
      return res.status(400).json({ message: 'Product and conversation participant are required' });
    }

    // Cast to real ObjectIds after validation: the raw body values never
    // reach a query filter, so an operator object ({"$ne": ...}) cannot be
    // smuggled in — and Sonar's NoSQL-injection rule stays green.
    const productId = new mongoose.Types.ObjectId(product);
    const otherId = new mongoose.Types.ObjectId(otherUserId);

    // Only a participant of this conversation may mark its messages read —
    // a stranger gets 403 even though the update itself would match nothing.
    const isParticipant = await Message.exists({
      product: productId,
      $or: [
        { sender: req.user._id, receiver: otherId },
        { sender: otherId, receiver: req.user._id },
      ],
    });
    if (!isParticipant) {
      return res.status(403).json({ message: 'You are not part of this conversation' });
    }

    const result = await Message.updateMany(
      { product: productId, sender: otherId, receiver: req.user._id, read: false },
      { $set: { read: true } },
    );
    const marked = result.modifiedCount || 0;

    // Tell the other side live so their ticks flip to read without polling.
    if (marked > 0) {
      const io = req.app.get('socketIo');
      if (io) {
        io.to(`user:${otherUserId}`).emit('message:read', {
          product,
          reader: req.user._id,
          readAt: new Date().toISOString(),
        });
      }
    }

    return res.status(200).json({ marked });
  } catch (error) {
    console.error('Marking messages read failed:', error);
    return res.status(500).json({ message: 'Could not mark messages as read' });
  }
};

const getUnreadCount = async (req, res) => {
  try {
    // Scoped by construction: only messages addressed to the logged-in
    // user, still unread. Nobody else's count can leak through this.
    const unread = await Message.countDocuments({ receiver: req.user._id, read: false });
    return res.status(200).json({ unread });
  } catch (error) {
    console.error('Unread count failed:', error);
    return res.status(500).json({ message: 'Could not load unread count' });
  }
};

module.exports = {
  sendMessage,
  getMessages,
  markMessagesRead,
  getUnreadCount,
  uploadChatImage,
};
