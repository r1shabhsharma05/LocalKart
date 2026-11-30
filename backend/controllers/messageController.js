const Message = require('../models/Message');
const Product = require('../models/Product');
const mongoose = require('mongoose');

const { sameCampus } = require('../utils/campus');

const sendMessage = async (req, res) => {
  try {
    const { receiver, product, content } = req.body;

    if (!mongoose.isValidObjectId(receiver) || !mongoose.isValidObjectId(product) || typeof content !== 'string' || !content.trim()) {
      return res.status(400).json({ message: 'Receiver, product and a message are required' });
    }

    if (content.trim().length > 2000) {
      return res.status(400).json({ message: 'Messages must be 2,000 characters or fewer' });
    }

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
      content: content.trim(),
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
};
