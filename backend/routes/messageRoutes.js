const express = require('express');
const { sendMessage, getMessages, markMessagesRead } = require('../controllers/messageController');
const protect = require('../middleware/authMiddleware');

const router = express.Router();

router.post('/', protect, sendMessage);
router.post('/read', protect, markMessagesRead);
router.get('/', protect, getMessages);

module.exports = router;
