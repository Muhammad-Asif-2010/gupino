const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const multer = require("multer");
const { Readable } = require("stream");
const webpush = require("web-push");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.use(cors());
app.use(express.json({ limit: "15mb" }));
app.use(express.static(path.join(__dirname, "www")));

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const REFRESH_TOKEN = process.env.GOOGLE_REFRESH_TOKEN;
const GUPINO_FOLDER_ID = process.env.GOOGLE_FOLDER_ID || "1HGCiTZJfzBfmo7NcJAwNfHs9pI4T4hXo";

const OAUTH_HOST = ["oauth2", "googleapis", "com"].join(".");
const API_HOST = ["www", "googleapis", "com"].join(".");
const DRIVE_WEB_HOST = ["drive", "google", "com"].join(".");

const OAUTH_TOKEN_URL = `https://${OAUTH_HOST}/token`;
const DRIVE_FILES_URL = `https://${API_HOST}/drive/v3/files`;
const DRIVE_UPLOAD_URL = `https://${API_HOST}/upload/drive/v3/files`;
const DRIVE_THUMB_BASE = `https://${DRIVE_WEB_HOST}/thumbnail?id=`;
const DRIVE_DL_BASE = `https://${DRIVE_WEB_HOST}/uc?export=download&id=`;

const uploadMem = multer({ storage: multer.memoryStorage() });

const PRIVATE_DIR = path.join(__dirname, "private_data");
if (!fs.existsSync(PRIVATE_DIR)) fs.mkdirSync(PRIVATE_DIR, { recursive: true });
const DB_FILE = path.join(PRIVATE_DIR, "gupino-data.json");

let db = { users: {}, chats: {}, posts: [], calls: [], notifications: [], vapidKeys: null };
if (fs.existsSync(DB_FILE)) {
  try {
    const loaded = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    db = { users: {}, chats: {}, posts: [], calls: [], notifications: [], vapidKeys: null, ...loaded };
  } catch (e) {}
}

function initVapid() {
  if (!db.vapidKeys || !db.vapidKeys.publicKey || !db.vapidKeys.privateKey) {
    db.vapidKeys = webpush.generateVAPIDKeys();
  }
  webpush.setVapidDetails(
    "mailto:support@gupino.vectovision.net",
    db.vapidKeys.publicKey,
    db.vapidKeys.privateKey
  );
}
initVapid();

let cachedAccessToken = null;
let tokenExpiryTime = 0;

async function getDriveAccessToken() {
  if (cachedAccessToken && Date.now() < tokenExpiryTime) {
    return cachedAccessToken;
  }
  const res = await fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: CLIENT_ID || "",
      client_secret: CLIENT_SECRET || "",
      refresh_token: REFRESH_TOKEN || "",
      grant_type: "refresh_token"
    })
  });
  const data = await res.json();
  if (!data.access_token) {
    throw new Error(data.error_description || data.error || "OAuth token refresh failed.");
  }
  cachedAccessToken = data.access_token;
  tokenExpiryTime = Date.now() + (data.expires_in - 120) * 1000;
  return cachedAccessToken;
}

async function deleteDriveFile(fileId) {
  if (!fileId) return;
  try {
    const token = await getDriveAccessToken();
    await fetch(`${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` }
    });
  } catch (e) {}
}

let dbFileId = null;

async function loadDBFromDrive() {
  try {
    const token = await getDriveAccessToken();
    const q = encodeURIComponent(`name='gupino-data.json' and '${GUPINO_FOLDER_ID}' in parents and trashed=false`);
    const searchRes = await fetch(`${DRIVE_FILES_URL}?q=${q}&fields=files(id,name)`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const searchData = await searchRes.json();
    if (searchData.files && searchData.files.length > 0) {
      dbFileId = searchData.files[0].id;
      const dlRes = await fetch(`${DRIVE_FILES_URL}/${dbFileId}?alt=media`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const cloudDb = await dlRes.json();
      if (cloudDb && cloudDb.users) {
        const currentVapid = db.vapidKeys;
        db = { users: {}, chats: {}, posts: [], calls: [], notifications: [], ...cloudDb };
        if (!db.vapidKeys) db.vapidKeys = currentVapid;
        initVapid();
        fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
      }
    }
  } catch (e) {}
}
loadDBFromDrive();

async function saveDB() {
  if (!fs.existsSync(PRIVATE_DIR)) fs.mkdirSync(PRIVATE_DIR, { recursive: true });
  const jsonText = JSON.stringify(db, null, 2);
  fs.writeFileSync(DB_FILE, jsonText);

  try {
    const token = await getDriveAccessToken();
    if (dbFileId) {
      await fetch(`${DRIVE_UPLOAD_URL}/${dbFileId}?uploadType=media`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: jsonText
      });
    } else {
      const boundary = "gupino_db_boundary";
      const metadata = JSON.stringify({ name: "gupino-data.json", parents: [GUPINO_FOLDER_ID] });
      const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${jsonText}\r\n--${boundary}--`;
      const createRes = await fetch(`${DRIVE_UPLOAD_URL}?uploadType=multipart`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": `multipart/related; boundary=${boundary}` },
        body
      });
      const created = await createRes.json();
      if (created.id) dbFileId = created.id;
    }
  } catch (e) {}
}

async function sendBackgroundPush(targetPhone, payloadObj) {
  const targetUser = db.users[targetPhone];
  if (!targetUser || !Array.isArray(targetUser.pushSubscriptions) || targetUser.pushSubscriptions.length === 0) {
    return;
  }

  const validSubs = [];
  for (const sub of targetUser.pushSubscriptions) {
    try {
      await webpush.sendNotification(sub, JSON.stringify(payloadObj), {
        TTL: payloadObj.type === "incoming_call" ? 45 : 3600,
        urgency: "high"
      });
      validSubs.push(sub);
    } catch (err) {
      if (err.statusCode !== 404 && err.statusCode !== 410) {
        validSubs.push(sub);
      }
    }
  }

  if (validSubs.length !== targetUser.pushSubscriptions.length) {
    targetUser.pushSubscriptions = validSubs;
    saveDB();
  }
}

// Push Subscription Endpoints
app.get("/api/vapid-public-key", (req, res) => {
  initVapid();
  res.json({ publicKey: db.vapidKeys.publicKey });
});

app.post("/api/push-subscribe", (req, res) => {
  const { phone, subscription } = req.body;
  const user = db.users[phone];
  if (!user || !subscription || !subscription.endpoint) {
    return res.status(400).json({ error: "Invalid push subscription." });
  }

  if (!Array.isArray(user.pushSubscriptions)) user.pushSubscriptions = [];
  const exists = user.pushSubscriptions.some(s => s.endpoint === subscription.endpoint);
  if (!exists) {
    user.pushSubscriptions.push(subscription);
    saveDB();
  }
  res.json({ success: true });
});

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
      pushSubscriptions: [],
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
      const match = user.avatar.match(/[?&]id=([^&]+)/) || user.avatar.match(/\/api\/stream\/([^/?]+)/);
      if (match && match[1]) deleteDriveFile(match[1]);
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
    const token = await getDriveAccessToken();
    const ext = path.extname(req.file.originalname).toLowerCase() || ".bin";
    const numericId = `${Date.now()}${Math.floor(100 + Math.random() * 900)}`;
    const cleanName = `gupino_${numericId}${ext}`;

    const initRes = await fetch(`${DRIVE_UPLOAD_URL}?uploadType=resumable`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": req.file.mimetype
      },
      body: JSON.stringify({ name: cleanName, parents: [GUPINO_FOLDER_ID] })
    });
    const uploadUrl = initRes.headers.get("location");
    if (!uploadUrl) {
      const errText = await initRes.text();
      throw new Error(errText || "Failed to start upload.");
    }
    const upRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": req.file.mimetype },
      body: req.file.buffer
    });
    const fileData = await upRes.json();

    await fetch(`${DRIVE_FILES_URL}/${fileData.id}/permissions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ role: "reader", type: "anyone" })
    });

    const isImg = req.file.mimetype.startsWith("image/");
    const fileUrl = isImg
      ? `${DRIVE_THUMB_BASE}${fileData.id}&sz=w1000`
      : `${DRIVE_DL_BASE}${fileData.id}`;

    res.json({
      success: true,
      fileUrl,
      driveFileName: cleanName,
      numericId,
      fileName: req.file.originalname,
      fileType: req.file.mimetype
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "Direct Drive upload failed." });
  }
});

app.post("/api/init-direct-upload", async (req, res) => {
  const { fileName, mimeType, fileSize } = req.body;
  try {
    const token = await getDriveAccessToken();
    const initRes = await fetch(`${DRIVE_UPLOAD_URL}?uploadType=resumable`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": mimeType || "video/mp4",
        "X-Upload-Content-Length": String(fileSize || 0)
      },
      body: JSON.stringify({ name: fileName, parents: [GUPINO_FOLDER_ID] })
    });
    const uploadUrl = initRes.headers.get("location");
    if (!uploadUrl) return res.status(500).json({ error: "Failed to start upload session." });
    res.json({ success: true, uploadUrl });
  } catch (e) {
    res.status(500).json({ error: "Upload init error." });
  }
});

app.put("/api/upload-chunk", express.raw({ type: "*/*", limit: "12mb" }), async (req, res) => {
  const uploadUrl = req.headers["x-upload-url"];
  const contentRange = req.headers["x-content-range"];
  if (!uploadUrl || !contentRange) {
    return res.status(400).json({ error: "Missing upload headers." });
  }
  try {
    const driveRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: {
        "Content-Length": String(req.body.length),
        "Content-Range": contentRange
      },
      body: req.body
    });
    if (driveRes.status === 308) {
      return res.json({ success: true, status: 308 });
    }
    const text = await driveRes.text();
    let data = {};
    try { data = JSON.parse(text); } catch (e) {}
    if (driveRes.status >= 200 && driveRes.status < 300) {
      return res.json({ success: true, status: driveRes.status, id: data.id });
    }
    res.status(driveRes.status).json({ error: text || "Chunk upload failed." });
  } catch (e) {
    res.status(500).json({ error: "Chunk relay error." });
  }
});

app.post("/api/make-public", async (req, res) => {
  const { fileId, mimeType } = req.body;
  try {
    const token = await getDriveAccessToken();
    await fetch(`${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}/permissions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ role: "reader", type: "anyone" })
    });

    const isImg = (mimeType || "").startsWith("image/");
    const fileUrl = isImg
      ? `${DRIVE_THUMB_BASE}${fileId}&sz=w1000`
      : `${DRIVE_DL_BASE}${fileId}`;

    res.json({ success: true, fileId, fileUrl });
  } catch (e) {
    res.status(500).json({ error: "Permission update failed." });
  }
});

app.get("/api/stream/:fileId", async (req, res) => {
  try {
    const token = await getDriveAccessToken();
    const headers = { Authorization: `Bearer ${token}` };
    if (req.headers.range) headers.Range = req.headers.range;

    const driveRes = await fetch(`${DRIVE_FILES_URL}/${encodeURIComponent(req.params.fileId)}?alt=media`, { headers });
    res.status(driveRes.status);

    ["content-type", "content-length", "content-range", "accept-ranges"].forEach(h => {
      const val = driveRes.headers.get(h);
      if (val) res.setHeader(h, val);
    });
    if (!driveRes.headers.get("content-type")?.startsWith("video/")) {
      res.setHeader("Content-Type", "video/mp4");
    }

    Readable.fromWeb(driveRes.body).pipe(res);
  } catch (e) {
    res.status(500).end();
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

app.get("/api/media/:slug", (req, res) => {
  const slug = req.params.slug;
  const post = (db.posts || []).find(p => p.slug === slug || p.id === slug);
  if (!post) return res.status(404).json({ error: "Media not found." });

  post.views = (post.views || 0) + 1;
  saveDB();

  res.json({
    success: true,
    post: {
      ...post,
      authorName: db.users[post.authorPhone]?.name || post.authorPhone,
      authorAvatar: db.users[post.authorPhone]?.avatar || "",
      authorFollowers: (db.users[post.authorPhone]?.followers || []).length
    }
  });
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
    const match = (u || "").match(/[?&]id=([^&]+)/) || (u || "").match(/\/api\/stream\/([^/?]+)/);
    if (match && match[1]) deleteDriveFile(match[1]);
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

const pendingCalls = {};

io.on("connection", (socket) => {
  socket.on("register_user", (phone) => {
    if (phone) {
      socket.join(`user_${phone}`);
      if (pendingCalls[phone] && Date.now() - pendingCalls[phone].timestamp < 45000) {
        socket.emit("incoming_call", pendingCalls[phone]);
      }
    }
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

    const recipient = db.chats[chatId].participants.find(p => p !== sender);
    if (recipient) {
      sendBackgroundPush(recipient, {
        type: "chat_message",
        title: msg.senderName,
        body: file ? `Sent an attachment: ${file.fileName}` : text,
        url: `/#/chat/${encodeURIComponent(sender)}`
      });
    }
  });

  socket.on("call_user", ({ to, from, fromName, callType, offer }) => {
    const callData = { from, fromName, callType, offer, timestamp: Date.now() };
    pendingCalls[to] = callData;
    io.to(`user_${to}`).emit("incoming_call", callData);

    sendBackgroundPush(to, {
      type: "incoming_call",
      title: `Incoming ${callType}`,
      body: `${fromName || from} is calling you on Gupino...`,
      from,
      fromName: fromName || from,
      callType
    });
  });

  socket.on("answer_call", ({ to, answer }) => {
    if (pendingCalls[to]) delete pendingCalls[to];
    io.to(`user_${to}`).emit("call_accepted", { answer });
  });

  socket.on("ice_candidate", ({ to, candidate }) => {
    io.to(`user_${to}`).emit("ice_candidate", { candidate });
  });

  socket.on("end_call", ({ to }) => {
    if (pendingCalls[to]) delete pendingCalls[to];
    Object.keys(pendingCalls).forEach(k => {
      if (pendingCalls[k].from === to) delete pendingCalls[k];
    });
    io.to(`user_${to}`).emit("call_ended");
  });
});

const PORT = process.env.PORT || 8080;
server.listen(PORT, "0.0.0.0", () => {
  console.log(`Gupino Server running on port ${PORT}`);
});
