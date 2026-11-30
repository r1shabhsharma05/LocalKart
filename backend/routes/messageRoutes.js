const express = require('express');
const { sendMessage, getMessages, markMessagesRead, getUnreadCount, uploadChatImage } = require('../controllers/messageController');
const protect = require('../middleware/authMiddleware');
const upload = require('../config/multer');
const validateUploadedImages = require('../middleware/validateUploadedImages');

const router = express.Router();

router.post('/', protect, sendMessage);
router.post('/upload', protect, upload.array('image', 1), validateUploadedImages, uploadChatImage);
router.post('/read', protect, markMessagesRead);
router.get('/unread-count', protect, getUnreadCount);
router.get('/', protect, getMessages);

module.exports = router;
