const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const multer = require("multer");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "www")));

const PRIVATE_DIR = path.join(__dirname, "private_data");
const UPLOADS_DIR = path.join(PRIVATE_DIR, "uploads");
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

app.use("/uploads", express.static(UPLOADS_DIR));

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || ".bin";
    const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const randomPart = Math.random().toString(36).substring(2, 7);
    cb(null, `gupino_${datePart}_${Date.now()}_${randomPart}${ext}`);
  }
});
const upload = multer({ storage });

const DB_FILE = path.join(PRIVATE_DIR, "gupino-data.json");
let db = { users: {}, chats: {}, posts: [], calls: [] };
if (fs.existsSync(DB_FILE)) {
  const loaded = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  db = { users: {}, chats: {}, posts: [], calls: [], ...loaded };
}
function saveDB() {
  if (!fs.existsSync(PRIVATE_DIR)) fs.mkdirSync(PRIVATE_DIR, { recursive: true });
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

const pendingOtps = {};

// 1. SEND OTP API
app.post("/api/send-otp", (req, res) => {
  const { phone } = req.body;
  if (!phone) return res.status(400).json({ error: "Phone number is required." });

  const otp = Math.floor(100000 + Math.random() * 900000).toString();
  pendingOtps[phone] = otp;
  console.log(`\n[GUPINO OTP] Code for ${phone}: ${otp}\n`);
  res.json({ success: true, testOtp: otp });
});

// 2. VERIFY OTP & LOGIN API
app.post("/api/verify-otp", (req, res) => {
  const { name, phone, otp } = req.body;
  if (pendingOtps[phone] !== otp) {
    return res.status(400).json({ error: "Invalid OTP code." });
  }
  delete pendingOtps[phone];

  if (!db.users[phone]) {
    db.users[phone] = {
      name: name,
      phone: phone,
      bio: "Hey there! I am using Gupino.",
      avatar: "",
      friends: [],
      privacyOnline: true,
      privacyReceipts: true
    };
  } else if (name) {
    db.users[phone].name = name;
  }
  saveDB();
  io.emit("profile_updated", db.users[phone]);
  res.json({ success: true, user: db.users[phone] });
});

// 3. UPDATE PROFILE
app.post("/api/update-profile", (req, res) => {
  const { phone, name, bio, avatar, newPhone } = req.body;
  const user = db.users[phone];
  if (!user) return res.status(404).json({ error: "User not found." });

  if (name) user.name = name.trim();
  if (bio !== undefined) user.bio = bio.trim();
  if (avatar !== undefined) user.avatar = avatar;

  if (newPhone && newPhone !== phone) {
    if (db.users[newPhone]) return res.status(400).json({ error: "This phone number is already registered." });
    user.phone = newPhone;
    db.users[newPhone] = user;
    delete db.users[phone];
  }

  saveDB();
  io.emit("profile_updated", user);
  res.json({ success: true, user });
});

// 4. ADD FRIEND API
app.post("/api/add-friend", (req, res) => {
  const { myPhone, friendPhone } = req.body;
  const me = db.users[myPhone];
  const friend = db.users[friendPhone];
  if (!me || !friend) return res.status(404).json({ error: "User not found." });

  if (!me.friends) me.friends = [];
  if (!me.friends.includes(friendPhone)) {
    me.friends.push(friendPhone);
    saveDB();
  }
  res.json({ success: true, friends: me.friends });
});

// 5. GOOGLE DRIVE 15GB CLOUD FILE UPLOAD API
const GOOGLE_DRIVE_SCRIPT_URL = "https://script.google.com/macros/s/AKfycbx3TjRWNXQJxMCjGwUtasxHCn3GUMi75GODkvjDksuvPeBJoRzOJ6h7VajA5Ed4ioHH_w/exec";
const uploadMem = multer({ storage: multer.memoryStorage() });

app.post("/api/upload", uploadMem.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded." });

  try {
    const ext = path.extname(req.file.originalname).toLowerCase() || ".bin";
    const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const randomPart = Math.random().toString(36).substring(2, 7);
    const cleanName = `gupino_${datePart}_${Date.now()}_${randomPart}${ext}`;
    const base64Data = req.file.buffer.toString("base64");

    const driveRes = await fetch(GOOGLE_DRIVE_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fileName: cleanName,
        mimeType: req.file.mimetype,
        base64: base64Data
      })
    });

    const driveData = await driveRes.json();
    if (driveData.success) {
      return res.json({
        success: true,
        fileUrl: driveData.fileUrl,
        fileName: req.file.originalname,
        fileType: req.file.mimetype
      });
    } else {
      return res.status(500).json({ error: driveData.error });
    }
  } catch (err) {
    return res.status(500).json({ error: "Google Drive upload failed." });
  }
});


// 6. USER-SPECIFIC CLEAR CHAT & START CHAT API
app.post("/api/clear-chat", (req, res) => {
  const { chatId, phone } = req.body;
  const chat = db.chats[chatId];
  if (!chat || !phone) return res.status(404).json({ error: "Chat not found" });

  chat.messages.forEach(m => {
    if (!m.deletedFor) m.deletedFor = [];
    if (!m.deletedFor.includes(phone)) m.deletedFor.push(phone);
  });

  if (!chat.lastMessageFor) chat.lastMessageFor = {};
  chat.lastMessageFor[phone] = "Chat cleared";
  saveDB();

  res.json({ success: true });
});

app.post("/api/start-chat", (req, res) => {
  const { myPhone, targetPhone } = req.body;
  const targetUser = db.users[targetPhone];

  if (!targetUser) {
    return res.status(404).json({ error: "No Gupino account found on this phone number." });
  }

  const chatId = [myPhone, targetPhone].sort().join("_");
  if (!db.chats[chatId]) {
    db.chats[chatId] = {
      id: chatId,
      participants: [myPhone, targetPhone],
      messages: [],
      lastMessage: "Chat started"
    };
    saveDB();
  }

  const visibleMessages = (db.chats[chatId].messages || []).filter(
    m => !(m.deletedFor && m.deletedFor.includes(myPhone))
  );

  const liveChat = {
    ...db.chats[chatId],
    messages: visibleMessages,
    peers: {
      [myPhone]: db.users[myPhone],
      [targetPhone]: db.users[targetPhone]
    }
  };

  res.json({ success: true, chat: liveChat, peer: targetUser });
});

// 7. GET USER DATA
app.get("/api/dashboard/:phone", (req, res) => {
  const phone = decodeURIComponent(req.params.phone).trim();
  const me = db.users[phone];
  if (!me) return res.status(404).json({ error: "User not found" });

  const userChats = Object.values(db.chats)
    .filter(c => {
      if (!c.id || c.id.startsWith("comm_")) return false;
      const parts = Array.isArray(c.participants) ? c.participants : c.id.split("_");
      return parts.includes(phone);
    })
    .map(c => {
      const parts = Array.isArray(c.participants) ? c.participants : c.id.split("_");
      const peers = {};
      parts.forEach(p => {
        peers[p] = db.users[p] || { name: p, phone: p, avatar: "" };
      });
      const visibleMsgs = (c.messages || []).filter(
        m => !(m.deletedFor && m.deletedFor.includes(phone))
      );
      const customLast = (c.lastMessageFor && c.lastMessageFor[phone]) || c.lastMessage;
      return { ...c, participants: parts, peers, messages: visibleMsgs, lastMessage: customLast };
    });

  const userCalls = (db.calls || []).filter(c => c.caller === phone || c.receiver === phone);

  const enrichedPosts = (db.posts || [])
    .filter(post => {
      if (post.authorPhone === phone) return true;
      if (post.visibility === "private") return false;
      if (post.visibility === "friends") {
        const authorFriends = db.users[post.authorPhone]?.friends || [];
        return authorFriends.includes(phone);
      }
      return true;
    })
    .map(post => ({
      ...post,
      authorName: db.users[post.authorPhone]?.name || post.authorPhone,
      authorAvatar: db.users[post.authorPhone]?.avatar || ""
    }));

  res.json({
    user: me,
    chats: userChats,
    calls: userCalls,
    posts: enrichedPosts
  });
});

// 8. SOCIAL REELS & VIDEOS API
app.post("/api/posts", (req, res) => {
  const { authorPhone, title, caption, tags, hashtags, visibility, allowComments, category, file } = req.body;
  if (!authorPhone || (!caption && !file)) {
    return res.status(400).json({ error: "Content is required." });
  }

  const newPost = {
    id: "post_" + Date.now(),
    authorPhone,
    title: title || "Gupino Original",
    caption: caption || "",
    tags: tags || "",
    hashtags: hashtags || "",
    visibility: visibility || "public",
    allowComments: allowComments !== false,
    category: category || "reel",
    file: file || null,
    likes: [],
    comments: [],
    time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  };

  db.posts.unshift(newPost);
  saveDB();
  io.emit("feed_updated");
  res.json({ success: true, post: newPost });
});

app.delete("/api/posts/:id", (req, res) => {
  const { phone } = req.body;
  const idx = db.posts.findIndex(p => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: "Post not found" });
  if (db.posts[idx].authorPhone !== phone) return res.status(403).json({ error: "Unauthorized" });

  db.posts.splice(idx, 1);
  saveDB();
  io.emit("feed_updated");
  res.json({ success: true });
});

app.post("/api/posts/:id/like", (req, res) => {
  const { phone } = req.body;
  const post = db.posts.find(p => p.id === req.params.id);
  if (!post) return res.status(404).json({ error: "Post not found" });

  const idx = post.likes.indexOf(phone);
  if (idx === -1) post.likes.push(phone);
  else post.likes.splice(idx, 1);

  saveDB();
  io.emit("post_liked", { postId: post.id, count: post.likes.length });
  res.json({ success: true });
});

app.post("/api/posts/:id/comment", (req, res) => {
  const { phone, text } = req.body;
  const post = db.posts.find(p => p.id === req.params.id);
  if (!post || !text) return res.status(400).json({ error: "Invalid request" });

  post.comments.push({
    authorName: db.users[phone]?.name || phone,
    text: text.trim()
  });
  saveDB();
  io.emit("feed_updated");
  res.json({ success: true });
});

// 9. LOG CALL API
app.post("/api/calls", (req, res) => {
  const { caller, receiver, type } = req.body;
  const callLog = {
    id: "call_" + Date.now(),
    caller,
    receiver,
    callerName: db.users[caller]?.name || caller,
    receiverName: db.users[receiver]?.name || receiver,
    type: type || "Voice",
    time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  };
  db.calls.unshift(callLog);
  saveDB();
  io.emit("call_logged", callLog);
  res.json({ success: true, call: callLog });
});

// 10. REAL-TIME SOCKET MESSAGING & WEBRTC CALL SIGNALING
io.on("connection", (socket) => {
  socket.on("register_user", (phone) => {
    if (phone) socket.join(`user_${phone}`);
  });

  socket.on("join_chat", (chatId) => {
    socket.join(chatId);
  });

  socket.on("send_message", ({ chatId, sender, text, file }) => {
    const msg = {
      sender,
      senderName: db.users[sender]?.name || sender,
      text: text || "",
      file: file || null,
      time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    };

    if (!db.chats[chatId]) {
      const parts = chatId.split("_");
      db.chats[chatId] = {
        id: chatId,
        participants: parts,
        messages: [],
        lastMessage: ""
      };
    }

    db.chats[chatId].messages.push(msg);
    db.chats[chatId].lastMessage = file ? `Attachment: ${file.fileName}` : text;
    if (db.chats[chatId].lastMessageFor) delete db.chats[chatId].lastMessageFor;
    saveDB();

    io.to(chatId).emit("receive_message", { chatId, msg });
    io.emit("chat_activity", { chatId, msg, participants: db.chats[chatId].participants });
  });

  socket.on("call_user", ({ to, from, fromName, callType, offer }) => {
    io.to(`user_${to}`).emit("incoming_call", { from, fromName, callType, offer });
  });

  socket.on("answer_call", ({ to, answer }) => {
    io.to(`user_${to}`).emit("call_accepted", { answer });
  });

  socket.on("ice_candidate", ({ to, candidate }) => {
    io.to(`user_${to}`).emit("ice_candidate", { candidate });
  });

  socket.on("end_call", ({ to }) => {
    io.to(`user_${to}`).emit("call_ended");
  });
});

const PORT = process.env.PORT || 8080;
server.listen(PORT, "0.0.0.0", () => {
  console.log(`Gupino Server running on port ${PORT}`);
});
