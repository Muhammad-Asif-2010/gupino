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
app.use(express.json({ limit: "50mb" }));
app.use(express.static(path.join(__dirname, "www")));

const GOOGLE_DRIVE_SCRIPT_URL = "https://script.google.com/macros/s/AKfycbx3TjRWNXQJxMCjGwUtasxHCn3GUMi75GODkvjDksuvPeBJoRzOJ6h7VajA5Ed4ioHH_w/exec";
const uploadMem = multer({ storage: multer.memoryStorage() });

const PRIVATE_DIR = path.join(__dirname, "private_data");
if (!fs.existsSync(PRIVATE_DIR)) fs.mkdirSync(PRIVATE_DIR, { recursive: true });
const DB_FILE = path.join(PRIVATE_DIR, "gupino-data.json");

let db = { users: {}, chats: {}, posts: [], calls: [], notifications: [] };
if (fs.existsSync(DB_FILE)) {
  try {
    const loaded = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    db = { users: {}, chats: {}, posts: [], calls: [], notifications: [], ...loaded };
  } catch (e) {}
}

async function loadDBFromDrive() {
  try {
    const res = await fetch(GOOGLE_DRIVE_SCRIPT_URL);
    const cloudDb = await res.json();
    if (cloudDb && cloudDb.users) {
      db = { users: {}, chats: {}, posts: [], calls: [], notifications: [], ...cloudDb };
      fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
    }
  } catch (e) {}
}
loadDBFromDrive();

function saveDB() {
  if (!fs.existsSync(PRIVATE_DIR)) fs.mkdirSync(PRIVATE_DIR, { recursive: true });
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
  fetch(GOOGLE_DRIVE_SCRIPT_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({ action: "save_db", db })
  }).catch(() => {});
}

const pendingOtps = {};

app.post("/api/send-otp", (req, res) => {
  const { phone } = req.body;
  if (!phone) return res.status(400).json({ error: "Phone number is required." });

  const otp = Math.floor(100000 + Math.random() * 900000).toString();
  pendingOtps[phone] = otp;
  res.json({ success: true, testOtp: otp });
});

app.post("/api/verify-otp", (req, res) => {
  const { name, phone, otp } = req.body;
  if (pendingOtps[phone] !== otp) {
    return res.status(400).json({ error: "Invalid verification code." });
  }
  delete pendingOtps[phone];

  if (!db.users[phone]) {
    db.users[phone] = {
      name: name,
      phone: phone,
      bio: "",
      avatar: "",
      friends: [],
      followers: [],
      following: [],
      reposted: [],
      privateProfile: false,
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

app.post("/api/update-profile", (req, res) => {
  const { phone, name, bio, avatar, newPhone, privateProfile, privacyOnline, privacyReceipts } = req.body;
  const user = db.users[phone];
  if (!user) return res.status(404).json({ error: "User not found." });

  if (name !== undefined) user.name = name.trim();
  if (bio !== undefined) user.bio = bio.trim();
  if (avatar !== undefined) {
  if (user.avatar && user.avatar !== avatar) {
  const match = user.avatar.match(/[?&]id=([^&]+)/);
  if (match && match[1]) {
        fetch(GOOGLE_DRIVE_SCRIPT_URL, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify({ action: "delete_file", fileId: match[1] })
        }).catch(() => {});
      }
    }
    user.avatar = avatar;
  }

  if (privateProfile !== undefined) user.privateProfile = Boolean(privateProfile);
  if (privacyOnline !== undefined) user.privacyOnline = Boolean(privacyOnline);
  if (privacyReceipts !== undefined) user.privacyReceipts = Boolean(privacyReceipts);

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

app.post("/api/follow", (req, res) => {
  const { myPhone, targetPhone } = req.body;
  const me = db.users[myPhone];
  const target = db.users[targetPhone];
  if (!me || !target || myPhone === targetPhone) return res.status(400).json({ error: "Invalid request." });

  if (!me.following) me.following = [];
  if (!target.followers) target.followers = [];

  const idx = me.following.indexOf(targetPhone);
  if (idx === -1) {
    me.following.push(targetPhone);
    if (!target.followers.includes(myPhone)) target.followers.push(myPhone);
    db.notifications.unshift({
      id: "notif_" + Date.now(),
      to: targetPhone,
      text: `${me.name} started following you.`,
      time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    });
  } else {
    me.following.splice(idx, 1);
    target.followers = target.followers.filter(p => p !== myPhone);
  }

  saveDB();
  io.emit("profile_updated", target);
  res.json({ success: true, following: me.following, followersCount: target.followers.length });
});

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

app.post("/api/upload", uploadMem.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded." });

  try {
    const ext = path.extname(req.file.originalname).toLowerCase() || ".bin";
    const numericId = `${Date.now()}${Math.floor(100 + Math.random() * 900)}`;
    const cleanName = `gupino_${numericId}${ext}`;
    const base64Data = req.file.buffer.toString("base64");

    const driveRes = await fetch(GOOGLE_DRIVE_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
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
        driveFileName: cleanName,
        numericId: numericId,
        fileName: req.file.originalname,
        fileType: req.file.mimetype
      });
    } else {
      return res.status(500).json({ error: driveData.error });
    }
  } catch (err) {
    return res.status(500).json({ error: "Cloud storage upload failed." });
  }
});
app.post("/api/init-direct-upload", async (req, res) => {
  const { fileName, mimeType, fileSize } = req.body;
  try {
    const driveRes = await fetch(GOOGLE_DRIVE_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action: "init_direct_upload", fileName, mimeType, fileSize })
    });
    res.json(await driveRes.json());
  } catch (e) {
    res.status(500).json({ error: "Could not initialize direct upload." });
  }
});

app.put("/api/upload-chunk", express.raw({ type: "application/octet-stream", limit: "9mb" }), async (req, res) => {
  const url = req.get("X-Upload-Url") || "";
  const range = req.get("X-Content-Range");
  if (!url.startsWith("https://www.googleapis.com/upload/drive/") || !range) {
    return res.status(400).json({ error: "Invalid upload URL or range." });
  }
  try {
    const r = await fetch(url, { method: "PUT", headers: { "Content-Range": range }, body: req.body, redirect: "manual" });
    if (r.status === 308) return res.json({ success: true });
    if (!r.ok) {
      console.error("Drive chunk:", r.status, await r.text());
      return res.status(500).json({ error: `Drive upload error (${r.status})` });
    }
    const file = await r.json();
    res.json({ success: true, id: file.id });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Chunk upload failed." });
  }
});

app.post("/api/make-public", async (req, res) => {
  const { fileId, mimeType } = req.body;
  try {
    const driveRes = await fetch(GOOGLE_DRIVE_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action: "make_public", fileId, mimeType })
    });
    res.json(await driveRes.json());
  } catch (e) {
    res.status(500).json({ error: "Could not finalize file permissions." });
  }
});

app.get("/api/raw-chunk/:chunkId", async (req, res) => {
  try {
    const driveRes = await fetch(`${GOOGLE_DRIVE_SCRIPT_URL}?chunkId=${encodeURIComponent(req.params.chunkId)}`);
    const driveData = await driveRes.json();
    res.json(driveData);
  } catch (e) {
    res.status(500).json({ error: "Chunk load failed." });
  }
});


app.post("/api/upload-base64", async (req, res) => {
  const { base64, mimeType, ext } = req.body;
  if (!base64) return res.status(400).json({ error: "No data provided." });

  try {
    const cleanExt = ext || ".jpg";
    const numericId = `${Date.now()}${Math.floor(100 + Math.random() * 900)}`;
    const cleanName = `gupino_${numericId}${cleanExt}`;
    const rawBase64 = base64.includes(",") ? base64.split(",")[1] : base64;

    const driveRes = await fetch(GOOGLE_DRIVE_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        fileName: cleanName,
        mimeType: mimeType || "image/jpeg",
        base64: rawBase64
      })
    });

    const driveData = await driveRes.json();
    if (driveData.success) {
      return res.json({ success: true, fileUrl: driveData.fileUrl, driveFileName: cleanName, numericId });
    }
    return res.status(500).json({ error: driveData.error });
  } catch (err) {
    return res.status(500).json({ error: "Thumbnail upload failed." });
  }
});

app.post("/api/clear-chat", (req, res) => {
  const { chatId, phone } = req.body;
  const chat = db.chats[chatId];
  if (!chat || !phone) return res.status(404).json({ error: "Chat not found." });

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
  const chatId = [myPhone, targetPhone].sort().join("_");
  const targetUser = db.users[targetPhone] || (db.chats[chatId] ? { name: targetPhone, phone: targetPhone, avatar: "" } : null);

  if (!targetUser) {
    return res.status(404).json({ error: "No Gupino account found on this phone number." });
  }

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
      [myPhone]: db.users[myPhone] || { name: myPhone, phone: myPhone, avatar: "" },
      [targetPhone]: targetUser
    }
  };

  res.json({ success: true, chat: liveChat, peer: targetUser });
});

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
      const author = db.users[post.authorPhone];
      if (author && author.privateProfile) {
        const followers = author.followers || [];
        if (!followers.includes(phone)) return false;
      }
      if (post.visibility === "private") return false;
      if (post.visibility === "unlisted") return false;
      return true;
    })
    .map(post => ({
      ...post,
      authorName: db.users[post.authorPhone]?.name || post.authorPhone,
      authorAvatar: db.users[post.authorPhone]?.avatar || "",
      authorFollowers: (db.users[post.authorPhone]?.followers || []).length
    }));

  const userNotifs = (db.notifications || []).filter(n => n.to === phone);

  res.json({
    user: me,
    chats: userChats,
    calls: userCalls,
    posts: enrichedPosts,
    notifications: userNotifs
  });
});

app.get("/api/stream/:fileId", async (req, res) => {
  const fileId = req.params.fileId;
  const driveUrl = `https://google.com{encodeURIComponent(fileId)}&export=download&confirm=t`;

  try {
    const headers = {};
    if (req.headers.range) headers.Range = req.headers.range;

    const driveRes = await fetch(driveUrl, { headers });
    res.status(driveRes.status);

    ["content-type", "content-length", "content-range", "accept-ranges"].forEach(h => {
      const val = driveRes.headers.get(h);
      if (val) res.setHeader(h, val);
    });
    if (!driveRes.headers.get("content-type")?.startsWith("video/")) {
      res.setHeader("Content-Type", "video/mp4");
    }

    const { Readable } = require("stream");
    Readable.fromWeb(driveRes.body).pipe(res);
  } catch (e) {
    res.status(500).end();
  }
});



app.post("/api/posts", (req, res) => {
  const {
    authorPhone,
    title,
    caption,
    tags,
    relatedPostId,
    visibility,
    allowComments,
    language,
    isPortrait,
    category,
    thumbnailUrl,
    file
  } = req.body;

  if (!authorPhone || !file) {
    return res.status(400).json({ error: "Media file is required." });
  }

  const slug = file.numericId || String(Date.now());
  const finalCategory = category || (isPortrait ? "short" : "video");

  const newPost = {
    id: "post_" + slug,
    slug: slug,
    authorPhone,
    title: title || "Gupino Creation",
    caption: caption || "",
    tags: Array.isArray(tags) ? tags : [],
    relatedPostId: relatedPostId || "",
    visibility: visibility || "public",
    allowComments: allowComments !== false,
    language: language || "English",
    isPortrait: Boolean(isPortrait),
    category: finalCategory,
    thumbnailUrl: thumbnailUrl || "",
    file: file,
    views: 0,
    likes: [],
    comments: [],
    time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  };

  db.posts.unshift(newPost);
  saveDB();
  io.emit("feed_updated");
  res.json({ success: true, post: newPost });
});

app.post("/api/posts/:id/view", (req, res) => {
  const post = db.posts.find(p => p.id === req.params.id);
  if (!post) return res.status(404).json({ error: "Not found" });
  post.views = (post.views || 0) + 1;
  saveDB();
  res.json({ success: true, views: post.views });
});

app.post("/api/posts/:id/repost", (req, res) => {
  const { phone } = req.body;
  const user = db.users[phone];
  const post = db.posts.find(p => p.id === req.params.id);
  if (!user || !post) return res.status(404).json({ error: "Not found" });

  if (!user.reposted) user.reposted = [];
  const idx = user.reposted.indexOf(post.id);
  if (idx === -1) user.reposted.push(post.id);
  else user.reposted.splice(idx, 1);

  saveDB();
  res.json({ success: true, reposted: user.reposted });
});

app.delete("/api/posts/:id", (req, res) => {
  const { phone } = req.body;
  const idx = db.posts.findIndex(p => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: "Post not found." });
  if (db.posts[idx].authorPhone !== phone) return res.status(403).json({ error: "Unauthorized." });

  const post = db.posts[idx];
  [post.file?.fileUrl, post.thumbnailUrl].forEach(u => {
    const match = (u || "").match(/(?:[?&]id=|\/file\/d\/)([^&\/]+)/);
    if (match && match[1]) {
      fetch(GOOGLE_DRIVE_SCRIPT_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ action: "delete_file", fileId: match[1] })
      }).catch(() => {});
    }
  });

  db.posts.splice(idx, 1);
  saveDB();
  io.emit("feed_updated");
  res.json({ success: true });
});

app.post("/api/posts/:id/like", (req, res) => {
  const { phone } = req.body;
  const post = db.posts.find(p => p.id === req.params.id);
  if (!post) return res.status(404).json({ error: "Post not found." });

  const idx = post.likes.indexOf(phone);
  if (idx === -1) {
    post.likes.push(phone);
    if (post.authorPhone !== phone && db.users[phone]) {
      db.notifications.unshift({
        id: "notif_" + Date.now(),
        to: post.authorPhone,
        text: `${db.users[phone].name} liked "${post.title}".`,
        time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      });
    }
  } else {
    post.likes.splice(idx, 1);
  }

  saveDB();
  io.emit("post_liked", { postId: post.id, count: post.likes.length });
  res.json({ success: true });
});

app.post("/api/posts/:id/comment", (req, res) => {
  const { phone, text } = req.body;
  const post = db.posts.find(p => p.id === req.params.id);
  if (!post || !text) return res.status(400).json({ error: "Invalid request." });

  post.comments.push({
    authorName: db.users[phone]?.name || phone,
    text: text.trim()
  });

  if (post.authorPhone !== phone && db.users[phone]) {
    db.notifications.unshift({
      id: "notif_" + Date.now(),
      to: post.authorPhone,
      text: `${db.users[phone].name} commented on "${post.title}".`,
      time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    });
  }

  saveDB();
  io.emit("feed_updated");
  res.json({ success: true });
});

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
