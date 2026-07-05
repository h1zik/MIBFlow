const express = require('express');
const router = express.Router();
const ChatMessage = require('../models/chatMessage');
const User = require('../models/user');
const { Op } = require('sequelize');
const rateLimit = require('express-rate-limit');
const { authenticate } = require('../middleware/authMiddleware');

const MAX_MESSAGE_LENGTH = 2000;
const CONVERSATION_LIMIT = 200; // most recent N messages returned per conversation

// Apply authentication middleware to all chat routes
router.use(authenticate);

// Get available users grouped by role (excludes the current user)
router.get('/users', async (req, res) => {
    try {
        const currentUserId = req.user.id;

        const users = await User.findAll({
            where: { id: { [Op.ne]: currentUserId } },
            attributes: ['id', 'username', 'role'],
            order: [['role', 'ASC'], ['username', 'ASC']]
        });

        const usersByRole = users.reduce((acc, user) => {
            (acc[user.role] = acc[user.role] || []).push({ id: user.id, username: user.username });
            return acc;
        }, {});

        res.json(usersByRole);
    } catch (error) {
        console.error('Error fetching users:', error);
        res.status(500).json({ error: 'Failed to fetch users' });
    }
});

// Unread summary for the current user: total + per-sender counts (for badges).
router.get('/unread-count', async (req, res) => {
    try {
        const userId = req.user.id;
        const unread = await ChatMessage.findAll({
            where: { receiverId: userId, isRead: false, messageType: 'user' },
            attributes: ['senderId']
        });
        const bySender = {};
        for (const m of unread) bySender[m.senderId] = (bySender[m.senderId] || 0) + 1;
        res.json({ total: unread.length, bySender });
    } catch (error) {
        console.error('Error fetching unread count:', error);
        res.status(500).json({ error: 'Failed to fetch unread count' });
    }
});

// The conversation between the current user and one peer, oldest→newest.
// ?sinceId=N returns only messages newer than N (used for lightweight polling) and
// does NOT mark anything read; a full load (no sinceId) marks the peer's messages read.
router.get('/conversation/:peerId', async (req, res) => {
    try {
        const userId = req.user.id;
        const peerId = parseInt(req.params.peerId, 10);
        if (!Number.isInteger(peerId) || peerId <= 0) {
            return res.status(400).json({ error: 'Invalid recipient' });
        }

        const where = {
            messageType: 'user',
            [Op.or]: [
                { senderId: userId, receiverId: peerId },
                { senderId: peerId, receiverId: userId }
            ]
        };
        const sinceId = parseInt(req.query.sinceId, 10);
        const isPoll = Number.isInteger(sinceId) && sinceId > 0;
        if (isPoll) where.id = { [Op.gt]: sinceId };

        const messages = await ChatMessage.findAll({
            where,
            include: [{ model: User, as: 'sender', attributes: ['id', 'username', 'role'] }],
            order: [['id', 'ASC']],
            limit: CONVERSATION_LIMIT,
            attributes: ['id', 'message', 'senderId', 'receiverId', 'messageType', 'isRead', 'createdAt']
        });

        // On a full open of the conversation, mark the peer's messages as read.
        if (!isPoll) {
            await ChatMessage.update(
                { isRead: true },
                { where: { senderId: peerId, receiverId: userId, isRead: false } }
            );
        }

        res.json(messages);
    } catch (error) {
        console.error('Error fetching conversation:', error);
        res.status(500).json({ error: 'Failed to fetch conversation' });
    }
});

// Rate-limit sending so a stuck client / abuse can't flood the table.
const sendLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 40,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'You are sending messages too quickly. Please slow down.' }
});

// Send a chat message
router.post('/send', sendLimiter, async (req, res) => {
    try {
        const senderId = req.user.id;
        const text = typeof req.body.message === 'string' ? req.body.message.trim() : '';
        const recipientId = parseInt(req.body.recipientId, 10);

        if (!text) {
            return res.status(400).json({ error: 'Message is required' });
        }
        if (text.length > MAX_MESSAGE_LENGTH) {
            return res.status(400).json({ error: `Message is too long (max ${MAX_MESSAGE_LENGTH} characters)` });
        }
        if (!Number.isInteger(recipientId) || recipientId <= 0) {
            return res.status(400).json({ error: 'A valid recipient is required' });
        }
        if (recipientId === senderId) {
            return res.status(400).json({ error: 'You cannot send a message to yourself' });
        }

        const recipient = await User.findByPk(recipientId);
        if (!recipient) {
            return res.status(404).json({ error: 'Recipient not found' });
        }

        const chatMessage = await ChatMessage.create({
            message: text,
            senderId,
            receiverId: recipientId,
            messageType: 'user'
        });

        res.json({
            success: true,
            message: {
                id: chatMessage.id,
                message: chatMessage.message,
                senderId,
                receiverId: recipientId,
                createdAt: chatMessage.createdAt
            }
        });
    } catch (error) {
        console.error('Error sending message:', error);
        res.status(500).json({ error: 'Failed to send message' });
    }
});

// Mark messages as read — by peer (all from that sender) or by explicit ids.
router.post('/mark-read', async (req, res) => {
    try {
        const userId = req.user.id;
        const peerId = parseInt(req.body.peerId, 10);
        const { messageIds } = req.body;

        const where = { receiverId: userId, isRead: false };
        if (Number.isInteger(peerId) && peerId > 0) {
            where.senderId = peerId;
        } else if (Array.isArray(messageIds) && messageIds.length > 0) {
            where.id = messageIds;
        } else {
            return res.status(400).json({ error: 'peerId or messageIds is required' });
        }

        await ChatMessage.update({ isRead: true }, { where });
        res.json({ success: true });
    } catch (error) {
        console.error('Error marking messages as read:', error);
        res.status(500).json({ error: 'Failed to mark messages as read' });
    }
});

module.exports = router;
