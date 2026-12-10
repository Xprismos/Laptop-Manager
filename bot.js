const TelegramBot = require("node-telegram-bot-api");
const Database = require("better-sqlite3");

let database;

async function initDB() {
  database = new Database("./bot.db");
  database.pragma("busy_timeout = 5000");
  // Retain the existing database journal mode for this deployment.



    database.exec(`
  CREATE TABLE IF NOT EXISTS laptop_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    laptop_id INTEGER,
    laptop_name TEXT,
    user_id INTEGER,
    username TEXT,
    action TEXT,
    action_time TEXT
  )
`);

  database.exec(`
    CREATE TABLE IF NOT EXISTS laptops (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT,
      status TEXT DEFAULT 'stasis',
      group_type TEXT DEFAULT 'stasis',
      assigned_to INTEGER,
      assigned_username TEXT
    )
  `);

  if (!database.prepare("PRAGMA table_info(laptops)").all().some(c => c.name === "assigned_at")) database.exec(`ALTER TABLE laptops ADD COLUMN assigned_at TEXT`);
  if (!database.prepare("PRAGMA table_info(laptops)").all().some(c => c.name === "rustdesk_id")) database.exec(`ALTER TABLE laptops ADD COLUMN rustdesk_id TEXT`);
  if (!database.prepare("PRAGMA table_info(laptops)").all().some(c => c.name === "rustdesk_password")) database.exec(`ALTER TABLE laptops ADD COLUMN rustdesk_password TEXT`);
  if (!database.prepare("PRAGMA table_info(laptops)").all().some(c => c.name === "agent_connected")) database.exec(`ALTER TABLE laptops ADD COLUMN agent_connected INTEGER DEFAULT 0`);
  if (!database.prepare("PRAGMA table_info(laptops)").all().some(c => c.name === "advanced_security")) database.exec(`ALTER TABLE laptops ADD COLUMN advanced_security INTEGER DEFAULT 0`);

  database.exec(`
    CREATE TABLE IF NOT EXISTS agents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rustdesk_id TEXT UNIQUE,
      rustdesk_password TEXT,
      last_seen TEXT,
      laptop_id INTEGER
    )
  `);

  database.exec(`
    CREATE TABLE IF NOT EXISTS queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      username TEXT,
      group_type TEXT DEFAULT 'normal'
    )
  `);

  database.exec(`
    CREATE TABLE IF NOT EXISTS users (
      user_id INTEGER PRIMARY KEY,
      username TEXT,
      first_name TEXT,
      group_type TEXT
    )
  `);




  for (const [name,type] of [['offline_reason','TEXT'],['rotation_pending','INTEGER DEFAULT 0']]) {
    if (!database.prepare('PRAGMA table_info(laptops)').all().some(c=>c.name===name)) database.exec(`ALTER TABLE laptops ADD COLUMN ${name} ${type}`);
  }
  database.exec(`CREATE TABLE IF NOT EXISTS agent_connection_history (id INTEGER PRIMARY KEY, rustdesk_id TEXT NOT NULL, event TEXT NOT NULL, recorded_at TEXT NOT NULL)`);
  console.log("✅ DB initialized");
}

function db() {
  return {
    get: (sql, params = []) => Promise.resolve(database.prepare(sql).get(...params)),
    all: (sql, params = []) => Promise.resolve(database.prepare(sql).all(...params)),
    run: (sql, params = []) => Promise.resolve(database.prepare(sql).run(...params)),
    exec: (sql) => Promise.resolve(database.exec(sql))
  };
}



require("dotenv").config();
const relay = require("./relay");
const crypto = require("crypto");

const TOKEN = process.env.TOKEN;

const bot = new TelegramBot(TOKEN, { polling: false });

const GROUP_CHAT_ID = parseInt(process.env.GROUP_CHAT_ID);
const GROUP_CHAT_ID_2 = -1003657694389;
const EXPERT_GROUP_CHAT_ID = parseInt(process.env.EXPERT_GROUP_CHAT_ID);
const ADMIN_HELP_GROUP_ID = -1003970027998;
const ADMIN_IDS = [1302705638, 1532807099, 2117559048];
const SUPER_ADMIN_IDS = [2117559048, 1302705638 ]; // Add super admin user IDs here
const pendingChecks = {};
const missedChecks = {};
const adminState = {};
const pendingAdminHelp = {};
const cancelButton = [{ text: "🚫 Cancel", callback_data: "cancel" }];

const ready = (async () => {
  await initDB();
  await db().run(`
    CREATE TABLE IF NOT EXISTS custom_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      chat_id INTEGER NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    )
  `);
  await db().run(`
    CREATE TABLE IF NOT EXISTS admin_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admin_id INTEGER NOT NULL,
      admin_username TEXT,
      action TEXT NOT NULL,
      details TEXT,
      timestamp TEXT NOT NULL
    )
  `);
  await db().run(`CREATE TABLE IF NOT EXISTS laptop_details (laptop_id INTEGER PRIMARY KEY, websites TEXT NOT NULL DEFAULT '', profile TEXT NOT NULL DEFAULT '')`);
  await db().run(`UPDATE laptops SET agent_connected = 0`);
  await db().run(`UPDATE laptops SET status='offline',offline_reason='agent' WHERE advanced_security=1 AND status IN ('available','assigned')`);
  await db().run(`UPDATE laptops SET status=CASE WHEN assigned_to IS NOT NULL THEN 'assigned' WHEN group_type='stasis' THEN 'stasis' ELSE 'available' END,offline_reason=NULL,rotation_pending=0 WHERE COALESCE(advanced_security,0)=0 AND status='offline' AND offline_reason='agent'`);
  console.log("🤖 Bot running");
})();

// ─── RELAY CALLBACKS ────────────────────────────────────────────────────────

function escapeMarkdown(text) {
  return (text || "").replace(/[_*[\]()~`>#+=|{}.!-]/g, "\\$&");
}

function stripEmoji(str) {
  return (str || "").replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{2300}-\u{23FF}\u{FE00}-\u{FEFF}★⭐]/gu, "").trim();
}

relay.onAgentConnect = async (rustdesk_id, password) => {
  await ready;
  const now = new Date().toISOString();
  await db().run(
    `INSERT INTO agents (rustdesk_id, rustdesk_password, last_seen)
     VALUES (?, ?, ?)
     ON CONFLICT(rustdesk_id) DO UPDATE SET
       rustdesk_password = agents.rustdesk_password,
       last_seen = excluded.last_seen`,
    [rustdesk_id, "unknown", now]
  );
  await db().run(`UPDATE laptops SET agent_connected = 1 WHERE rustdesk_id = ?`, [rustdesk_id]);
  await db().run(`INSERT INTO agent_connection_history(rustdesk_id,event,recorded_at) VALUES (?,'connected',?)`,[rustdesk_id,now]);
  const l=await db().get(`SELECT name FROM laptops WHERE rustdesk_id=? AND assigned_to IS NOT NULL`,[rustdesk_id]);
  if(l)await bot.sendMessage(ADMIN_HELP_GROUP_ID,`🟢 Assigned laptop ${l.name}: agent connected`).catch(()=>{});
  await recoverAgentLaptops(rustdesk_id);
  console.log(`✅ Agent registered in DB: ${rustdesk_id}`);
};

relay.onAgentDisconnect = async (rustdesk_id) => {
  await ready;
  if (relay.isConnected(rustdesk_id)) return;
  await db().run(`UPDATE laptops SET agent_connected = 0 WHERE rustdesk_id = ?`, [rustdesk_id]);
  await db().run(`UPDATE laptops SET status='offline',offline_reason='agent' WHERE rustdesk_id=? AND advanced_security=1 AND status IN ('available','assigned')`,[rustdesk_id]);
  await db().run(`INSERT INTO agent_connection_history(rustdesk_id,event,recorded_at) VALUES (?,'disconnected',?)`,[rustdesk_id,new Date().toISOString()]);
  const l=await db().get(`SELECT name FROM laptops WHERE rustdesk_id=? AND assigned_to IS NOT NULL`,[rustdesk_id]);
  if(l)await bot.sendMessage(ADMIN_HELP_GROUP_ID,`⚠️ Assigned laptop ${l.name}: agent disconnected`).catch(()=>{});
  console.log(`🔌 Agent marked offline in DB: ${rustdesk_id}`);
};

// ─── KEYBOARDS ──────────────────────────────────────────────────────────────

const normalKeyboard = {
  reply_markup: {
    keyboard: [["📥 Request Laptop"], ["💻 My Laptop"], ["ℹ️ About Laptop"], ["📤 Return Laptop"], ["📋 View Queue"], ["🆘 Admin Help"], ["🛠️ Admin Controls"]],
    resize_keyboard: true,
    persistent: true
  }
};

const expertKeyboard = {
  reply_markup: {
    keyboard: [["🖥️ Choose a Laptop"], ["💻 My Laptop"], ["ℹ️ About Laptop"], ["📤 Return Laptop"]],
    resize_keyboard: true,
    persistent: true
  }
};

// ─── HELPERS ────────────────────────────────────────────────────────────────

async function getGroupType(chatId) {
  if (chatId === EXPERT_GROUP_CHAT_ID) return "expert";
  if (chatId === GROUP_CHAT_ID || chatId === GROUP_CHAT_ID_2) return "normal";
  const cg = await db().get(`SELECT id FROM custom_groups WHERE chat_id = ?`, [chatId]);
  if (cg) return `cg_${cg.id}`;
  return null;
}

async function getGroupChatId(groupType) {
  if (groupType === "expert") return EXPERT_GROUP_CHAT_ID;
  if (groupType === "normal") return GROUP_CHAT_ID;
  const id = parseInt(groupType.replace("cg_", ""));
  if (isNaN(id)) return null;
  const cg = await db().get(`SELECT chat_id FROM custom_groups WHERE id = ?`, [id]);
  return cg ? cg.chat_id : null;
}

async function getGroupName(groupType) {
  if (groupType === "expert") return "Expert";
  if (groupType === "normal") return "Normal";
  const id = parseInt(groupType.replace("cg_", ""));
  if (isNaN(id)) return groupType;
  const cg = await db().get(`SELECT name FROM custom_groups WHERE id = ?`, [id]);
  return cg ? cg.name : groupType;
}

function getAssignedAt() {
  return new Date().toISOString();
}

function generatePassword() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz";
  let password = "";
  for (let i = 0; i < 16; i++) password += chars.charAt(crypto.randomInt(chars.length));
  return password;
}

function formatLogTime(iso) {
  if (!iso) return "unknown";
  const d = new Date(iso);
  return d.toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: true });
}

async function logAdminAction(adminId, adminUsername, action, details = "") {
  await db().run(
    `INSERT INTO admin_logs (admin_id, admin_username, action, details, timestamp) VALUES (?, ?, ?, ?, ?)`,
    [adminId, adminUsername || `User ${adminId}`, action, details, new Date().toISOString()]
  );
}

async function sendAuditResults(userId, logs, rangeLabel) {
  if (!logs.length) {
    await bot.sendMessage(userId, `📜 No activity found for ${rangeLabel}.`);
    return sendAdminPanel(userId);
  }
  const lines = logs.map(l => {
    const time = formatLogTime(l.timestamp);
    return `🕐 ${time}\n📌 ${l.action}${l.details ? `\n📝 ${l.details}` : ""}`;
  });
  // Split into chunks if too long for one message
  const chunks = [];
  let current = `📜 Audit Log — ${rangeLabel}\n\n`;
  for (const line of lines) {
    if ((current + line + "\n\n").length > 3800) {
      chunks.push(current);
      current = `📜 (continued)\n\n`;
    }
    current += line + "\n\n";
  }
  chunks.push(current);
  for (const chunk of chunks) await bot.sendMessage(userId, chunk);
  return sendAdminPanel(userId);
}

async function sendAdminPanel(targetId) {
  try {
    const isSuperAdmin = SUPER_ADMIN_IDS.includes(targetId);
    const extraButtons = isSuperAdmin ? [[{ text: "📜 Audit Log", callback_data: "audit_log" }]] : [];
    await bot.sendMessage(targetId, "🛠 Admin Panel", {
      reply_markup: {
        inline_keyboard: [
          [{ text: "➕ Add Laptop", callback_data: "add_laptop" }],
          [{ text: "📦 Stasis", callback_data: "stasis_menu" }],
          [{ text: "❌ Remove Laptop", callback_data: "remove_laptop" }],
          [{ text: "🔌 Offline", callback_data: "offline_menu" }],
          [{ text: "🔄 Transfer", callback_data: "transfer_menu" }],
          [{ text: "⚡ Force Assign", callback_data: "force_assign" }],
          [{ text: "🗑 Delete Laptop", callback_data: "delete_laptop" }],
          [{ text: "📊 Status", callback_data: "status" }],
          [{ text: "🔐 Security", callback_data: "security_menu" }],
          [{ text: "📝 Laptop Details", callback_data: "details_menu" }],
          [{ text: "📋 Laptop Logs", callback_data: "logs_menu" }],
          [{ text: "🕐 24h Workers", callback_data: "logs_24h" }],
          [{ text: "👥 Group Management", callback_data: "group_management" }],
          [{ text: "🗑 Clear Queue", callback_data: "clear_queue" }],
          ...extraButtons
        ]
      }
    });
  } catch (e) {
    console.log("Could not send admin panel:", e.message);
  }
}

async function notifyNeedsStart(chatId, username) {
  await bot.sendMessage(chatId,
    `⚠️ ${username}, you need to message the bot privately first. Open @YourBotUsername and press Start, then try again.`
  );
}

// Sends to both normal groups; pass options as you would to bot.sendMessage
async function sendToNormalGroups(message, options = {}) {
  await bot.sendMessage(GROUP_CHAT_ID, message, options);
  await bot.sendMessage(GROUP_CHAT_ID_2, message, options);
}

async function laptopDetails(laptop) {
  const d = await db().get(`SELECT * FROM laptop_details WHERE laptop_id = ?`, [laptop.id]);
  return `💻 ${laptop.name}\n\n🌐 Available websites:\n${d?.websites || "Not specified"}\n\n🔗 Profile: ${d?.profile || "Not specified"}`;
}
async function detailsList(userId, page=0, query="") {
  const all = (await db().all(`SELECT * FROM laptops ORDER BY name`)).filter(l=>l.name.toLowerCase().includes(query.toLowerCase()));
  page=Math.max(0,Math.min(page,Math.ceil(all.length/15)-1));
  adminState[userId]={action:"details_list",query};
  const rows=all.slice(page*15,page*15+15).map(l=>[{text:`${({available:"🟢",assigned:"💻",offline:"🔴",stasis:"📦"})[l.status] || "💻"} ${l.name} (${l.status})`,callback_data:`details_pick_${l.id}`}]);
  const nav=[];if(page>0)nav.push({text:"⬅️ Back",callback_data:`details_page_${page-1}`});if((page+1)*15<all.length)nav.push({text:"➡️ Next",callback_data:`details_page_${page+1}`});if(nav.length)rows.push(nav);
  rows.push([{text:"🔍 Search",callback_data:"details_search"}],cancelButton);
  return bot.sendMessage(userId,`📝 Laptop Details (${all.length} matches)`,{reply_markup:{inline_keyboard:rows}});
}
async function rotate(laptop) {
  if (!laptop.advanced_security) return null;
  if (!laptop.rustdesk_id || !relay.isConnected(laptop.rustdesk_id)) throw new Error("Security agent offline");
  const password=generatePassword();const result=await relay.setPassword(laptop.rustdesk_id,password);if (!result || result.success !== true) throw new Error("Password rotation not confirmed");
  await db().run(`UPDATE laptops SET rustdesk_password = ? WHERE id = ?`,[password,laptop.id]);
  await db().run(`UPDATE agents SET rustdesk_password = ? WHERE rustdesk_id = ?`,[password,laptop.rustdesk_id]);return password;
}
const laptopLocks=new Set(), workerLocks=new Set();
async function assignLaptopToUser(laptop,userId,username,groupChatId,allowStasis=false) {
  if(!laptop || laptopLocks.has(laptop.id)||workerLocks.has(userId)){await bot.sendMessage(groupChatId,'⏳ Laptop or request busy. Please retry.').catch(()=>{});return false;}
  laptopLocks.add(laptop.id);workerLocks.add(userId);
  let claimed=false, delivered=false, phase="validation";
  try {
    laptop=await db().get(`SELECT * FROM laptops WHERE id=?`,[laptop.id]);
    if(!laptop || !(laptop.status==='available'||(allowStasis&&laptop.status==='stasis')))throw new Error('Laptop unavailable');
    const group=await getGroupType(groupChatId);if(!group||(!allowStasis&&laptop.group_type!==group))throw new Error('Wrong group');
    if(laptop.advanced_security && !relay.isConnected(laptop.rustdesk_id)) {await db().run(`UPDATE laptops SET status='offline',offline_reason='agent' WHERE id=? AND status=?`,[laptop.id,laptop.status]);throw new Error('Security agent offline');}
    const now=getAssignedAt();
    const result=await db().run(`UPDATE laptops SET status='assigned',assigned_to=?,assigned_username=?,assigned_at=?,group_type=? WHERE id=? AND status=? AND NOT EXISTS (SELECT 1 FROM laptops WHERE assigned_to=?)`,[userId,username,now,group,laptop.id,laptop.status,userId]);
    if(result?.changes!==1)throw new Error('Assignment conflict or database adapter does not report changes');
    claimed=true;
    phase="rotation"; const password=await rotate(laptop);
    phase="details";
    const details=await laptopDetails(laptop);
    phase="delivery";
    try { await bot.sendMessage(userId,`🖥 You have been assigned: ${laptop.name}\n${password?`🆔 RustDesk ID: ${laptop.rustdesk_id}\n🔑 Password: ${password}\n\n`:""}${details}`,{protect_content:false}); delivered=true; } catch(e) {if(laptop.advanced_security)throw e; console.warn('Standard laptop DM failed',userId,e.response?.statusCode);}
    phase="logging";
    await db().run(`INSERT INTO laptop_logs (laptop_id,laptop_name,user_id,username,action,action_time) VALUES (?,?,?,?, 'assigned',?)`,[laptop.id,laptop.name,userId,username,now]);
    await db().run(`DELETE FROM queue WHERE user_id=?`,[userId]);
    claimed=false;
    await bot.sendMessage(groupChatId,`✅ ${username} has been assigned: ${laptop.name}`).catch(()=>{});
    if(group==='normal')await bot.sendMessage(groupChatId===GROUP_CHAT_ID?GROUP_CHAT_ID_2:GROUP_CHAT_ID,`✅ ${username} has been assigned: ${laptop.name}`).catch(()=>{});
    return true;
  } catch(e) {
    const code=e.response?.body?.error_code || e.response?.statusCode || e.code || '';
    console.error('Assignment failure', {laptopId:laptop?.id,userId,phase,code,reason:phase==='validation'?e.message:undefined});
    if(claimed && !delivered)await db().run(`UPDATE laptops SET status=?,offline_reason=?,rotation_pending=?,assigned_to=NULL,assigned_username=NULL,assigned_at=NULL,group_type=? WHERE id=?`,[laptop.advanced_security?'offline':laptop.status,laptop.advanced_security?'agent':null,laptop.advanced_security?1:0,laptop.group_type,laptop.id]);
    const message=delivered?'⚠️ Credentials delivered; assignment retained. Admin will review logging.':phase==='delivery'?'📩 Open the bot privately, press Start and retry.':phase==='rotation'||e.message==='Security agent offline'?'🔌 Agent or password rotation unavailable. Select another laptop.':phase==='validation'?'⚠️ '+e.message:'⚠️ Internal assignment error. Admin notified.';
    await bot.sendMessage(groupChatId,message).catch(()=>{});
    await bot.sendMessage(ADMIN_HELP_GROUP_ID,`⚠️ Assignment diagnostic: laptop ${laptop?.id}, worker ${userId}, stage ${phase}, code ${code || 'none'}`).catch(()=>{});return delivered;
  } finally {laptopLocks.delete(laptop?.id);workerLocks.delete(userId);}
}
async function recoverAgentLaptops(id) {
  for (const l of await db().all(`SELECT * FROM laptops WHERE rustdesk_id=? AND status='offline' AND offline_reason='agent'`,[id])) {
    if(laptopLocks.has(l.id)) continue;
    laptopLocks.add(l.id);
    try {
      const current=await db().get(`SELECT * FROM laptops WHERE id=?`,[l.id]);
      if(!current||current.status!=='offline'||current.offline_reason!=='agent'||!relay.isConnected(id))continue;
      const other=current.assigned_to && await db().get(`SELECT id FROM laptops WHERE assigned_to=? AND id<>? AND status='assigned'`,[current.assigned_to,current.id]);
      if(other) await db().run(`UPDATE laptops SET assigned_to=NULL,assigned_username=NULL,assigned_at=NULL,rotation_pending=1 WHERE id=?`,[l.id]);
      if(other||current.rotation_pending) await rotate(current);
      if(!relay.isConnected(id))continue;
      await db().run(`UPDATE laptops SET status=CASE WHEN assigned_to IS NOT NULL THEN 'assigned' WHEN group_type='stasis' THEN 'stasis' ELSE 'available' END,offline_reason=NULL,rotation_pending=0 WHERE id=? AND offline_reason='agent'`,[l.id]);
    } catch(e) { console.error('Agent recovery failed',l.id,e.message); await bot.sendMessage(ADMIN_HELP_GROUP_ID,`⚠️ ${l.name}: recovery failed; remains offline`).catch(()=>{}); }
    finally { laptopLocks.delete(l.id); }
  }
}
async function handleLaptopReturn(laptop,groupChatId) {
  if(laptopLocks.has(laptop.id))throw new Error('Laptop busy');laptopLocks.add(laptop.id);
  try {
    const current=await db().get(`SELECT * FROM laptops WHERE id=?`,[laptop.id]);
    if(!current||current.assigned_to!==laptop.assigned_to||!current.assigned_to)throw new Error('Assignment changed');
    database.transaction(()=>{
      database.prepare(`INSERT INTO laptop_logs (laptop_id,laptop_name,user_id,username,action,action_time) VALUES (?,?,?,?, 'returned',?)`).run(laptop.id,laptop.name,laptop.assigned_to,laptop.assigned_username,new Date().toISOString());
      database.prepare(`UPDATE laptops SET status='offline',offline_reason=CASE WHEN offline_reason='manual' THEN 'manual' ELSE 'agent' END,rotation_pending=?,assigned_to=NULL,assigned_username=NULL,assigned_at=NULL WHERE id=?`).run(current.advanced_security?1:0,laptop.id);
    })();
    try {
      await rotate(current);
      await db().run(`UPDATE laptops SET rotation_pending=0,status=CASE WHEN offline_reason='manual' THEN 'offline' WHEN group_type='stasis' THEN 'stasis' ELSE 'available' END,offline_reason=CASE WHEN offline_reason='manual' THEN 'manual' ELSE NULL END WHERE id=?`,[laptop.id]);
    } catch(e) { await bot.sendMessage(ADMIN_HELP_GROUP_ID,`⚠️ ${laptop.name}: returned; password rotation pending`).catch(()=>{}); }
  } finally {laptopLocks.delete(laptop.id);}
}

// ─── TRACK USER ─────────────────────────────────────────────────────────────

async function trackUser(userId, username, firstName, groupType) {
  await db().run(
    `INSERT INTO users (user_id, username, first_name, group_type)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       username = excluded.username,
       first_name = excluded.first_name,
       group_type = excluded.group_type`,
    [userId, username || null, firstName || null, groupType]
  );
}

// ─── QUEUE ──────────────────────────────────────────────────────────────────

async function askNextInQueue(laptopId, groupType) {
  const nextUser = await db().get(`SELECT * FROM queue WHERE group_type = ? ORDER BY id ASC LIMIT 1`, [groupType]);
  if (!nextUser) { console.log("Queue is empty for", groupType); return; }

  // Verify the laptop is still available — it may have been assigned already
  let laptop = await db().get(`SELECT * FROM laptops WHERE id = ? AND status = 'available' AND (COALESCE(advanced_security,0)=0 OR agent_connected=1)`, [laptopId]);
  if (!laptop) {
    laptop = await db().get(`SELECT * FROM laptops WHERE status = 'available' AND (COALESCE(advanced_security,0)=0 OR agent_connected=1) AND group_type = ?`, [groupType]);
    if (!laptop) { console.log("No available laptops for queue group:", groupType); return; }
  }

  laptopId = laptop.id;
  if (pendingChecks[nextUser.user_id]) {
    console.log(`User ${nextUser.user_id} already has pending check, skipping`);
    return;
  }

  const mention = nextUser.username ? `@${nextUser.username.replace("@", "")}` : `User ${nextUser.user_id}`;
  const targetGroupId = await getGroupChatId(groupType);
  if (!targetGroupId) { console.log("No chat ID found for group:", groupType); return; }
  const sendToTarget = async (msg, opts = {}) => {
    await bot.sendMessage(targetGroupId, msg, opts);
    if (groupType === "normal") await bot.sendMessage(GROUP_CHAT_ID_2, msg, opts);
  };

  await sendToTarget(
    `🔔 ${mention}, a laptop is available: ${laptop.name}\n\nAre you still available to work?`,
    {
      reply_markup: {
        inline_keyboard: [[
          { text: "✅ Yes", callback_data: `available_yes_${laptopId}_${nextUser.user_id}` },
          { text: "❌ No", callback_data: `available_no_${laptopId}_${nextUser.user_id}` }
        ]]
      }
    }
  );

  const timeout = setTimeout(async () => {
    if (!pendingChecks[nextUser.user_id]) return;
    delete pendingChecks[nextUser.user_id];

    missedChecks[nextUser.user_id] = (missedChecks[nextUser.user_id] || 0) + 1;

    if (missedChecks[nextUser.user_id] >= 2) {
      // Two strikes — remove from queue entirely
      delete missedChecks[nextUser.user_id];
      await db().run(`DELETE FROM queue WHERE id = ?`, [nextUser.id]);
      await sendToTarget(`❌ ${mention} didn't respond twice and has been removed from the queue.`);
    } else {
      // First strike — move to bottom
      await db().run(`DELETE FROM queue WHERE id = ?`, [nextUser.id]);
      await db().run(`INSERT INTO queue (user_id, username, group_type) VALUES (?, ?, ?)`, [nextUser.user_id, nextUser.username, groupType]);
      await sendToTarget(`⏰ ${mention} didn't respond in time and has been moved to the bottom of the queue. (1/2 — one more miss and you'll be removed)`);
    }

    // Only recurse if the next person in line is someone different
    const nextInLine = await db().get(`SELECT * FROM queue WHERE group_type = ? ORDER BY id ASC LIMIT 1`, [groupType]);
    if (nextInLine) {
      await askNextInQueue(laptopId, groupType);
    }
  }, 1 * 60 * 1000);

  pendingChecks[nextUser.user_id] = { laptopId, timeout, groupType };
}

// ─── START ───────────────────────────────────────────────────────────────────

bot.onText(/\/start/, async (msg) => {
  const chatId = msg.chat.id;
  const groupType = await getGroupType(chatId);
  if (msg.chat.type === "private") return bot.sendMessage(chatId, "👋 Welcome! Please use the group chat to interact with the bot.");
  if (groupType === "expert" || (groupType && groupType.startsWith("cg_"))) return bot.sendMessage(chatId, "👋 Welcome to Laptop Manager\n\n💻 Choose an option below to get started.", expertKeyboard);
  return bot.sendMessage(chatId, "👋 Welcome to Laptop Manager\n\n💻 Choose an option below to get started.", normalKeyboard);
});

// ─── MESSAGE HANDLER ─────────────────────────────────────────────────────────

bot.on("message", async (msg) => {
  const text = (msg.text || "").trim();
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const lower = text.replace(/^(?:📥|💻|ℹ️|📤|📋|🆘|🛠️|🖥️) (?=(?:Request Laptop|My Laptop|About Laptop|Return Laptop|View Queue|Admin Help|Admin Controls|Choose a Laptop)$)/, "").toLowerCase();
  const username = msg.from.username ? `@${msg.from.username}` : msg.from.first_name;
  const firstName = msg.from.first_name || "";
  const isAdmin = (ADMIN_IDS.includes(userId) || SUPER_ADMIN_IDS.includes(userId));
  const groupType = await getGroupType(chatId);

  if (msg.chat.type !== "private" && groupType) {
    await trackUser(userId, msg.from.username || null, firstName, groupType);
  }

  if (lower === "about laptop" || lower === "/about") {
    const l=await db().get(`SELECT * FROM laptops WHERE assigned_to=? AND status='assigned'`,[userId]);
    if(!l)return bot.sendMessage(chatId,"ℹ️ You do not have an assigned laptop.");
    try {await bot.sendMessage(userId,await laptopDetails(l),{protect_content:false});}catch{await notifyNeedsStart(chatId,username);}return;
  }
  if (msg.chat.type === "private" && !isAdmin) {
    return bot.sendMessage(chatId, "⚠️ Please use the group chat to interact with the bot.");
  }

  if (lower === "admin controls") {
    if (!isAdmin) return bot.sendMessage(chatId, "⛔ You don't have access to admin controls.");
    try {
      await bot.sendMessage(chatId, "🛠 Admin panel sent to your DM.");
      await sendAdminPanel(userId);
    } catch (e) {
      await notifyNeedsStart(chatId, username);
    }
    return;
  }

  // ── ADMIN HELP INPUT (non-admin users) ──
  if (adminState[userId] && adminState[userId].action === "awaiting_admin_help_issue") {
    const issue = text;
    const helpUserId = adminState[userId].helpUserId;
    const helpUsername = adminState[userId].helpUsername;
    delete adminState[userId];
    delete pendingAdminHelp[helpUserId];

    try {
const adminUsers = await db().all(
  `SELECT user_id, username FROM users WHERE user_id IN (${ADMIN_IDS.join(",")}) AND username IS NOT NULL`
);
const adminMentions = adminUsers.length
  ? adminUsers.map(u => `<a href="tg://user?id=${u.user_id}">${u.username}</a>`).join(" ")
  : "";
const helpMsg = `🆘 Admin Help Request\n\nFrom: ${helpUsername}\n\nIssue:\n${issue}${adminMentions ? `\n\n${adminMentions}` : ""}`;

await bot.sendMessage(ADMIN_HELP_GROUP_ID, helpMsg, { parse_mode: "HTML" });
      await bot.sendMessage(chatId, "✅ Your issue has been sent to the admins. Someone will assist you shortly.");
    } catch (e) {
      console.log("Admin help send error:", e.message);
      await bot.sendMessage(chatId, "❌ Could not send your message. Please try again.");
    }
    return;
  }

  // ── ADMIN TEXT INPUT ──
  if (adminState[userId]) {
    if (!isAdmin || msg.chat.type !== "private") return;
    const state=adminState[userId];
    if(state.action==="details_search")return detailsList(userId,0,text);
    if(state.action==="details_edit"){
      if(text.length>1500)return bot.sendMessage(userId,"⚠️ Maximum 1500 characters.");
      const value=text==="/clear"?"":text;
      if(state.field==="profile"&&value){try{const u=new URL(value);if(u.protocol!=="https:"||!(["docs.google.com","drive.google.com","sites.google.com","forms.gle"].includes(u.hostname)))throw Error();}catch{return bot.sendMessage(userId,"✍️ Enter a valid HTTPS Google profile link or /clear.");}}
      const l=await db().get(`SELECT * FROM laptops WHERE id=?`,[state.id]);if(!l)return sendAdminPanel(userId);
      await db().run(`INSERT INTO laptop_details(laptop_id) VALUES (?) ON CONFLICT(laptop_id) DO NOTHING`,[state.id]);
      const field=state.field==="profile"?"profile":"websites";
      await db().run(`UPDATE laptop_details SET ${field}=? WHERE laptop_id=?`,[value,state.id]);
      await logAdminAction(userId,username,"Edit Laptop Details",`${l.name}: ${field}`);delete adminState[userId];return bot.sendMessage(userId,await laptopDetails(l));
    }
    const reserved = ["request laptop", "my laptop", "return laptop", "view queue", "admin controls", "admin help", "choose a laptop"];
    if (reserved.includes(lower)) return;

    if (adminState[userId].action === "awaiting_remove_search") {
      const query = stripEmoji(text.toLowerCase().trim());
      delete adminState[userId];
      const allLaptops = await db().all(`SELECT * FROM laptops WHERE status = 'available' OR status = 'assigned'`);
      const laptops = allLaptops.filter(l => stripEmoji(l.name.toLowerCase()).includes(query));
      if (!laptops.length) {
        await bot.sendMessage(userId, `⚠️ No active laptops found matching "${text}". Try again.`);
        return sendAdminPanel(userId);
      }
      const buttons = laptops.map(l => ([{ text: `❌ ${l.name} (${l.status} - ${l.group_type})`, callback_data: `remove_${l.id}` }]));
      buttons.push([{ text: "🚫 Cancel", callback_data: "cancel" }]);
      return bot.sendMessage(userId, `📋 Select a laptop to put in stasis:`, { reply_markup: { inline_keyboard: buttons } });
    }

    if (adminState[userId].action === "awaiting_laptop_name") {
      const laptopName = text;
      delete adminState[userId];
      await db().run(`INSERT INTO laptops (name, status, group_type) VALUES (?, 'stasis', 'stasis')`, [laptopName]);
      await bot.sendMessage(userId, `✅ ${escapeMarkdown(laptopName)} added to stasis.`);
      await logAdminAction(userId, username, "Add Laptop", laptopName);
      await sendAdminPanel(userId);
      return;
    }

    if (adminState[userId].action === "awaiting_delete_search") {
      const query = stripEmoji(text.toLowerCase().trim());
      delete adminState[userId];
      const allLaptops = await db().all(`SELECT * FROM laptops`);
      const laptops = allLaptops.filter(l => stripEmoji(l.name.toLowerCase()).includes(query));
      if (!laptops.length) {
        await bot.sendMessage(userId, `⚠️ No laptops found matching "${text}".`);
        return sendAdminPanel(userId);
      }
      const buttons = laptops.map(l => ([{ text: `🗑 ${l.name} (${l.status} - ${l.group_type})`, callback_data: `confirmdelete_${l.id}` }]));
      buttons.push([{ text: "🚫 Cancel", callback_data: "cancel" }]);
      return bot.sendMessage(userId, `📋 Select a laptop to delete:`, { reply_markup: { inline_keyboard: buttons } });
    }

    if (adminState[userId].action === "awaiting_password_search") {
      const query = stripEmoji(text.toLowerCase().trim());
      delete adminState[userId];
      const allLaptops = await db().all(`SELECT * FROM laptops WHERE advanced_security = 1`);
      const laptops = allLaptops.filter(l => stripEmoji(l.name.toLowerCase()).includes(query));
      if (!laptops.length) {
        await bot.sendMessage(userId, `⚠️ No secure laptops found matching "${text}".`);
        return sendAdminPanel(userId);
      }
      const buttons = laptops.map(l => {
        const online = l.rustdesk_id && relay.isConnected(l.rustdesk_id) ? "🟢" : "🔴";
        return [{ text: `${online} ${l.name}`, callback_data: `showpw_${l.id}` }];
      });
      buttons.push([{ text: "🚫 Cancel", callback_data: "cancel" }]);
      return bot.sendMessage(userId, `📋 Select a laptop to view password:`, { reply_markup: { inline_keyboard: buttons } });
    }

    if (adminState[userId].action === "awaiting_deactivate_search") {
      const query = stripEmoji(text.toLowerCase().trim());
      delete adminState[userId];
      const allLaptops = await db().all(`SELECT * FROM laptops WHERE advanced_security = 1`);
      const laptops = allLaptops.filter(l => stripEmoji(l.name.toLowerCase()).includes(query));
      if (!laptops.length) {
        await bot.sendMessage(userId, `⚠️ No laptops with advanced security found matching "${text}".`);
        return sendAdminPanel(userId);
      }
      const buttons = laptops.map(l => {
        const online = relay.isConnected(l.rustdesk_id) ? "🟢" : "🔴";
        return [{ text: `${online} ${l.name}`, callback_data: `sec_do_deactivate_${l.id}` }];
      });
      buttons.push([{ text: "🚫 Cancel", callback_data: "cancel" }]);
      return bot.sendMessage(userId, `📋 Select a laptop to deactivate advanced security:`, { reply_markup: { inline_keyboard: buttons } });
    }

    if (adminState[userId].action === "awaiting_logs_search") {
      const query = stripEmoji(text.toLowerCase().trim());
      delete adminState[userId];
      const allLaptops = await db().all(`SELECT * FROM laptops`);
      const laptops = allLaptops.filter(l => stripEmoji(l.name.toLowerCase()).includes(query));
      if (!laptops.length) {
        await bot.sendMessage(userId, `⚠️ No laptops found matching "${text}".`);
        return sendAdminPanel(userId);
      }
      const buttons = laptops.map(l => ([{ text: `💻 ${l.name}`, callback_data: `showlogs_${l.id}` }]));
      buttons.push([{ text: "🚫 Cancel", callback_data: "cancel" }]);
      return bot.sendMessage(userId, `📋 Select a laptop to view logs:`, { reply_markup: { inline_keyboard: buttons } });
    }

    if (adminState[userId].action === "awaiting_security_name") {
      const { rustdesk_id } = adminState[userId];
      const query = stripEmoji(text.toLowerCase().trim());
      const allLaptops = await db().all(`SELECT * FROM laptops`);
      const matches = allLaptops.filter(l => stripEmoji(l.name.toLowerCase()).includes(query));

      if (!matches.length) {
        await bot.sendMessage(userId,
          `⚠️ No laptops found matching "${escapeMarkdown(text)}". Try again.`,
          { reply_markup: { inline_keyboard: [[{ text: "🚫 Cancel", callback_data: "cancel" }]] } }
        );
        return;
      }


      const buttons = matches.map(l => ([{ text: `💻 ${l.name}`, callback_data: `sec_pick_laptop_${l.id}_${rustdesk_id}` }]));
      buttons.push([{ text: "🚫 Cancel", callback_data: "cancel" }]);
      return bot.sendMessage(userId, `📋 Select the laptop to link:`, { reply_markup: { inline_keyboard: buttons } });
    }

    if (adminState[userId].action === "awaiting_audit_date") {
      if (!SUPER_ADMIN_IDS.includes(userId)) return;
      const { targetAdminId } = adminState[userId];
      delete adminState[userId];
      const dateInput = text.trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateInput)) {
        return bot.sendMessage(userId, "⚠️ Invalid format. Please use YYYY-MM-DD (e.g. 2026-07-18).");
      }
      const fromDate = new Date(dateInput).toISOString();
      const toDate = new Date(new Date(dateInput).getTime() + 24 * 60 * 60 * 1000).toISOString();
      const logs = await db().all(
        `SELECT * FROM admin_logs WHERE admin_id = ? AND timestamp >= ? AND timestamp < ? ORDER BY timestamp ASC`,
        [targetAdminId, fromDate, toDate]
      );
      return sendAuditResults(userId, logs, dateInput);
    }

    if (adminState[userId].action === "awaiting_group_name") {
      const groupName = text.trim();
      delete adminState[userId];
      adminState[userId] = { action: "awaiting_group_chat_id", groupName };
      return bot.sendMessage(userId,
        `✅ Group name: "${groupName}"\n\nNow enter the Telegram Group ID:\n\n(Make sure you've added the bot to the group first, then paste the group ID here)`,
        { reply_markup: { inline_keyboard: [cancelButton] } }
      );
    }

    if (adminState[userId].action === "awaiting_group_chat_id") {
      const chatIdInput = parseInt(text.trim());
      if (isNaN(chatIdInput)) {
        return bot.sendMessage(userId, "⚠️ Invalid ID. Please enter a valid number (negative for groups, e.g. -1001234567890).", { reply_markup: { inline_keyboard: [cancelButton] } });
      }
      const { groupName } = adminState[userId];
      delete adminState[userId];
      const existing = await db().get(`SELECT * FROM custom_groups WHERE chat_id = ?`, [chatIdInput]);
      if (existing) {
        await bot.sendMessage(userId, `⚠️ A group with this chat ID already exists: "${existing.name}".`);
        return sendAdminPanel(userId);
      }
      const result = await db().run(`INSERT INTO custom_groups (name, chat_id, created_at) VALUES (?, ?, ?)`, [groupName, chatIdInput, new Date().toISOString()]);
      const newGroupId = result.lastID;
      try {
        await bot.sendMessage(chatIdInput, `✅ Laptop Manager is now active in this group. Workers can request laptops using the buttons below.`, expertKeyboard);
        await bot.sendMessage(userId, `✅ Group "${groupName}" added and verified! The bot sent a confirmation message to the group.`);
        await logAdminAction(userId, username, "Add Group", groupName);
      } catch (e) {
        await bot.sendMessage(userId, `⚠️ Group "${groupName}" was saved but the bot couldn't send a message to it.\n\nMake sure the bot has been added to the group first.\n\nError: ${e.message}`);
        await logAdminAction(userId, username, "Add Group (unverified)", groupName);
      }
      return sendAdminPanel(userId);
    }

    if (adminState[userId].action === "awaiting_fa_search") {
      const query = text.replace(/^@/, "").toLowerCase();
      const results = await db().all(
        `SELECT * FROM users WHERE LOWER(username) LIKE ? OR LOWER(first_name) LIKE ?`,
        [`%${query}%`, `%${query}%`]
      );
      if (!results.length) {
        await bot.sendMessage(userId, `⚠️ No users found matching "${text}". Try again.`);
        return;
      }
      const buttons = results.map(u => {
        const label = u.username ? `@${u.username}` : u.first_name;
        return [{ text: label, callback_data: `fa_user_${u.user_id}_${u.group_type}` }];
      });
      buttons.push([{ text: "🔍 Search Again", callback_data: "force_assign" }]);
      buttons.push([{ text: "🚫 Cancel", callback_data: "cancel" }]);
      delete adminState[userId];
      return bot.sendMessage(userId, `📋 Select a user:`, { reply_markup: { inline_keyboard: buttons } });
    }
  }

  if (text === "/admin" && isAdmin) {
    try { await sendAdminPanel(userId); } catch (e) { await notifyNeedsStart(chatId, username); }
    return;
  }

  if (msg.chat.type === "private") return;

  // ── EXPERT GROUP ──
  if (groupType === "expert") {
    if (lower === "choose a laptop") {
      try {
        const existing = await db().get(`SELECT * FROM laptops WHERE assigned_to = ?`, [userId]);
        if (existing) return bot.sendMessage(chatId, `⚠️ You already have: ${existing.name}`);
        const expertLaptops = await db().all(`SELECT * FROM laptops WHERE status = 'available' AND (COALESCE(advanced_security,0)=0 OR agent_connected=1) AND group_type = 'expert'`);
        if (!expertLaptops.length) return bot.sendMessage(chatId, "⏳ No expert laptops available. Please try again later.");
        const buttons = expertLaptops.map(l => ([{ text: `💻 ${l.name}`, callback_data: `expert_pick_${l.id}` }]));
        return bot.sendMessage(chatId, "🖥 Select a laptop:", { reply_markup: { inline_keyboard: buttons } });
      } catch (err) {
        console.log("EXPERT CHOOSE ERROR:", err);
        return bot.sendMessage(chatId, "❌ Error occurred.");
      }
    }
    if (lower === "my laptop") {
      const laptop = await db().get(`SELECT * FROM laptops WHERE assigned_to = ?`, [userId]);
      if (!laptop) return bot.sendMessage(chatId, "❌ You don't have an expert laptop.");
      return bot.sendMessage(chatId, `💻 ${username} is assigned to: ${laptop.name}`);
    }
    if (lower === "return laptop") {
      try {
        const laptop = await db().get(`SELECT * FROM laptops WHERE assigned_to = ?`, [userId]);
        if (!laptop) return bot.sendMessage(chatId, "❌ You don't have an expert laptop.");
        await handleLaptopReturn(laptop, EXPERT_GROUP_CHAT_ID);
        await bot.sendMessage(chatId, `🔄 ${username} returned: ${laptop.name}`);
        const queueCount = await db().get(`SELECT COUNT(*) as count FROM queue WHERE group_type = 'expert'`);
        if (queueCount.count > 0) await askNextInQueue(laptop.id, "expert");
      } catch (err) {
        console.log("EXPERT RETURN ERROR:", err);
        return bot.sendMessage(chatId, "❌ Error occurred during return.");
      }
    }
    return;
  }

  // ── NORMAL GROUP ──
  if (groupType === "normal") {
    if (lower === "request laptop") {
      try {
        const existing = await db().get(`SELECT * FROM laptops WHERE assigned_to = ?`, [userId]);
        if (existing) return bot.sendMessage(chatId, `⚠️ You already have: ${existing.name}`);
        const inQueue = await db().get(`SELECT * FROM queue WHERE user_id = ? AND group_type = 'normal'`, [userId]);
        if (inQueue) return bot.sendMessage(chatId, "⏳ You are already in queue.");
        const sentMsg = await bot.sendMessage(chatId,
          `${username}, are you available to work?`,
          {
            reply_markup: {
              inline_keyboard: [[
                { text: "✅ Yes", callback_data: `req_confirm_yes_${userId}` },
                { text: "❌ No", callback_data: `req_confirm_no_${userId}` }
              ]]
            }
          }
        );
        const timeout = setTimeout(async () => {
          delete pendingAdminHelp[`req_${userId}`];
          try {
            await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: sentMsg.message_id });
            await bot.sendMessage(chatId, `⏰ ${username}, your request confirmation expired. Please make another request.`);
          } catch (e) { console.log("Request confirm timeout cleanup error:", e.message); }
        }, 3 * 60 * 1000);
        pendingAdminHelp[`req_${userId}`] = { chatId, timeout };
      } catch (err) {
        console.log("REQUEST ERROR:", err);
        return bot.sendMessage(chatId, "❌ Error occurred during request.");
      }
    }
    if (lower === "return laptop") {
      try {
        const laptop = await db().get(`SELECT * FROM laptops WHERE assigned_to = ?`, [userId]);
        if (!laptop) return bot.sendMessage(chatId, "❌ You don't have a laptop.");
        await handleLaptopReturn(laptop, GROUP_CHAT_ID);
        await bot.sendMessage(chatId, `🔄 ${username} returned: ${laptop.name}`);
        const queueCount = await db().get(`SELECT COUNT(*) as count FROM queue WHERE group_type = 'normal'`);
        if (queueCount.count > 0) await askNextInQueue(laptop.id, "normal");
      } catch (err) {
        console.log("RETURN ERROR:", err);
        return bot.sendMessage(chatId, "❌ Error occurred during return.");
      }
    }
    if (lower === "my laptop") {
      const laptop = await db().get(`SELECT * FROM laptops WHERE assigned_to = ?`, [userId]);
      if (!laptop) return bot.sendMessage(chatId, "❌ You don't have a laptop.");
      return bot.sendMessage(chatId, `💻 ${username} is assigned to: ${laptop.name}`);
    }
    if (lower.includes("view queue") || lower === "queue") {
      const queue = await db().all(`SELECT * FROM queue WHERE group_type = 'normal' ORDER BY id ASC`);
      if (!queue.length) return bot.sendMessage(chatId, "📊 Queue is empty.");
      const list = queue.map((q, i) => `${i + 1}. ${q.username || `User ${q.user_id}`}`).join("\n");
      return bot.sendMessage(chatId, `📊 QUEUE\n\n${list}`);
    }
    if (lower === "admin help") {
      const existing = pendingAdminHelp[userId];
      if (existing) return bot.sendMessage(chatId, "⏳ You already have a pending admin help request. Please type your issue.");
      pendingAdminHelp[userId] = true;
      adminState[userId] = { action: "awaiting_admin_help_issue", helpUserId: userId, helpUsername: username };
      return bot.sendMessage(chatId, "📝 Please type the issue you are facing and I will forward it to the admins.");
    }
  }

  // ── CUSTOM GROUP ──
  if (groupType && groupType.startsWith("cg_")) {
    const groupChatId = await getGroupChatId(groupType);
    if (lower === "choose a laptop") {
      try {
        const existing = await db().get(`SELECT * FROM laptops WHERE assigned_to = ?`, [userId]);
        if (existing) return bot.sendMessage(chatId, `⚠️ You already have: ${existing.name}`);
        const laptops = await db().all(`SELECT * FROM laptops WHERE status = 'available' AND (COALESCE(advanced_security,0)=0 OR agent_connected=1) AND group_type = ?`, [groupType]);
        if (!laptops.length) return bot.sendMessage(chatId, "⏳ No laptops available. Please try again later.");
        const buttons = laptops.map(l => ([{ text: `💻 ${l.name}`, callback_data: `cg_pick_${l.id}` }]));
        return bot.sendMessage(chatId, "🖥 Select a laptop:", { reply_markup: { inline_keyboard: buttons } });
      } catch (err) {
        console.log("CG CHOOSE ERROR:", err);
        return bot.sendMessage(chatId, "❌ Error occurred.");
      }
    }
    if (lower === "my laptop") {
      const laptop = await db().get(`SELECT * FROM laptops WHERE assigned_to = ?`, [userId]);
      if (!laptop) return bot.sendMessage(chatId, "❌ You don't have a laptop.");
      return bot.sendMessage(chatId, `💻 ${username} is assigned to: ${laptop.name}`);
    }
    if (lower === "return laptop") {
      try {
        const laptop = await db().get(`SELECT * FROM laptops WHERE assigned_to = ?`, [userId]);
        if (!laptop) return bot.sendMessage(chatId, "❌ You don't have a laptop.");
        await handleLaptopReturn(laptop, groupChatId);
        await bot.sendMessage(chatId, `🔄 ${username} returned: ${laptop.name}`);
        const queueCount = await db().get(`SELECT COUNT(*) as count FROM queue WHERE group_type = ?`, [groupType]);
        if (queueCount.count > 0) await askNextInQueue(laptop.id, groupType);
      } catch (err) {
        console.log("CG RETURN ERROR:", err);
        return bot.sendMessage(chatId, "❌ Error occurred during return.");
      }
    }
    return;
  }
});

// ─── CALLBACK HANDLER ────────────────────────────────────────────────────────

bot.on("callback_query", async (callbackQuery) => {
  const chatId = callbackQuery.message.chat.id;
  const userId = callbackQuery.from.id;
  const data = callbackQuery.data;
  const username = callbackQuery.from.username ? `@${callbackQuery.from.username}` : callbackQuery.from.first_name;
  const isAdmin = (ADMIN_IDS.includes(userId) || SUPER_ADMIN_IDS.includes(userId));

  try { await bot.answerCallbackQuery(callbackQuery.id); } catch (e) { console.log("Callback query expired"); }

  if (data.startsWith("cg_pick_")) {
    const laptopId = parseInt(data.replace("cg_pick_", ""));
    const existing = await db().get(`SELECT * FROM laptops WHERE assigned_to = ?`, [userId]);
    if (existing) return bot.sendMessage(chatId, `⚠️ You already have: ${existing.name}`);
    const laptop = await db().get(`SELECT * FROM laptops WHERE id = ?`, [laptopId]);
    if (!laptop || laptop.status !== "available") return bot.sendMessage(chatId, "⚠️ That laptop is no longer available.");
    await assignLaptopToUser(laptop, userId, username, chatId);
    return;
  }

  if (data.startsWith("expert_pick_")) {
    const laptopId = parseInt(data.split("_")[2]);
    const existing = await db().get(`SELECT * FROM laptops WHERE assigned_to = ?`, [userId]);
    if (existing) return bot.sendMessage(chatId, `⚠️ You already have: ${existing.name}`);
    const laptop = await db().get(`SELECT * FROM laptops WHERE id = ?`, [laptopId]);
    if (!laptop || laptop.status !== "available") return bot.sendMessage(chatId, "⚠️ That laptop is no longer available.");
    await assignLaptopToUser(laptop, userId, username, chatId);
    return;
  }

  if (data.startsWith("available_yes_")) {
    const parts = data.split("_");
    const laptopId = parseInt(parts[2]);
    const targetUserId = parseInt(parts[3]);
    if (userId !== targetUserId) return;
    if (!pendingChecks[userId] || pendingChecks[userId].laptopId !== laptopId) return bot.sendMessage(chatId, "⚠️ This request has already expired.");
    const groupType = pendingChecks[userId].groupType;
    clearTimeout(pendingChecks[userId].timeout);
    delete pendingChecks[userId];
    delete missedChecks[userId];
    const laptop = await db().get(`SELECT * FROM laptops WHERE id = ?`, [laptopId]);
    if (!laptop || laptop.status !== "available") return bot.sendMessage(chatId, "⚠️ Laptop is no longer available.");
    const targetGroupId = await getGroupChatId(groupType);
    await assignLaptopToUser(laptop, userId, username, targetGroupId);
    return;
  }

  if (data.startsWith("available_no_")) {
    const parts = data.split("_");
    const laptopId = parseInt(parts[2]);
    const targetUserId = parseInt(parts[3]);
    if (userId !== targetUserId) return;
    if (!pendingChecks[userId] || pendingChecks[userId].laptopId !== laptopId) return bot.sendMessage(chatId, "⚠️ This request has already expired.");
    const groupType = pendingChecks[userId].groupType;
    clearTimeout(pendingChecks[userId].timeout);
    delete pendingChecks[userId];
    delete missedChecks[userId];
    await db().run(`DELETE FROM queue WHERE user_id = ? AND group_type = ?`, [userId, groupType]);
    const targetGroupId = await getGroupChatId(groupType);
    await bot.sendMessage(targetGroupId, `${username} has opted out and been removed from the queue.`);
    if (groupType === "normal") await bot.sendMessage(GROUP_CHAT_ID_2, `${username} has opted out and been removed from the queue.`);
    await askNextInQueue(laptopId, groupType);
    return;
  }

  // ── REQUEST CONFIRMATION ──
  if (data.startsWith("req_confirm_yes_")) {
    const targetUserId = parseInt(data.replace("req_confirm_yes_", ""));
    if (userId !== targetUserId) return;
    const pending = pendingAdminHelp[`req_${userId}`];
    if (!pending) return bot.sendMessage(chatId, "⚠️ This request has already expired.");
    clearTimeout(pending.timeout);
    delete pendingAdminHelp[`req_${userId}`];
    try {
      await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: callbackQuery.message.message_id });
    } catch (e) {}
    try {
      const existing = await db().get(`SELECT * FROM laptops WHERE assigned_to = ?`, [userId]);
      if (existing) return bot.sendMessage(chatId, `⚠️ You already have: ${existing.name}`);
      const inQueue = await db().get(`SELECT * FROM queue WHERE user_id = ? AND group_type = 'normal'`, [userId]);
      if (inQueue) return bot.sendMessage(chatId, "⏳ You are already in queue.");
      // If others are already queued, join the back — don't jump ahead
      const queueCount = await db().get(`SELECT COUNT(*) as count FROM queue WHERE group_type = 'normal'`);
      if (queueCount.count > 0) {
        await db().run(`INSERT INTO queue (user_id, username, group_type) VALUES (?, ?, 'normal')`, [userId, username]);
        return bot.sendMessage(chatId, `⏳ There are people ahead of you. You've been added to the queue.`);
      }
      const laptop = await db().get(`SELECT * FROM laptops WHERE status = 'available' AND (COALESCE(advanced_security,0)=0 OR agent_connected=1) AND group_type = 'normal' ORDER BY RANDOM() LIMIT 1`);
      if (!laptop) {
        await db().run(`INSERT INTO queue (user_id, username, group_type) VALUES (?, ?, 'normal')`, [userId, username]);
        return bot.sendMessage(chatId, "⏳ No laptops available. You've been added to queue.");
      }
      await assignLaptopToUser(laptop, userId, username, GROUP_CHAT_ID);
    } catch (err) {
      console.log("REQUEST CONFIRM ERROR:", err);
      return bot.sendMessage(chatId, "❌ Error occurred during request.");
    }
    return;
  }

  if (data.startsWith("req_confirm_no_")) {
    const targetUserId = parseInt(data.replace("req_confirm_no_", ""));
    if (userId !== targetUserId) return;
    const pending = pendingAdminHelp[`req_${userId}`];
    if (!pending) return bot.sendMessage(chatId, "⚠️ This request has already expired.");
    clearTimeout(pending.timeout);
    delete pendingAdminHelp[`req_${userId}`];
    try {
      await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: callbackQuery.message.message_id });
    } catch (e) {}
    return bot.sendMessage(chatId, `👍 No problem ${username}. Request cancelled.`);
  }

  if (!isAdmin || callbackQuery.message.chat.type !== "private") return;
  if(data==="details_menu")return detailsList(userId);
  if(data==="details_search"){adminState[userId]={action:"details_search"};return bot.sendMessage(userId,"🔍 Type part of the laptop name.");}
  if(data.startsWith("details_page_"))return detailsList(userId,Number(data.split("_")[2]),adminState[userId]?.query||"");
  if(data.startsWith("details_pick_")){const id=Number(data.split("_")[2]);const l=await db().get(`SELECT * FROM laptops WHERE id=?`,[id]);if(!l)return detailsList(userId);return bot.sendMessage(userId,await laptopDetails(l),{reply_markup:{inline_keyboard:[[{text:"🌐 Edit websites",callback_data:`details_edit_websites_${id}`}],[{text:"🔗 Edit profile",callback_data:`details_edit_profile_${id}`}],cancelButton]}});}
  if(data.startsWith("details_edit_")){const [, ,field,id]=data.split("_");adminState[userId]={action:"details_edit",field,id:Number(id)};return bot.sendMessage(userId,"✍️ Enter new value, or /clear to remove it.");}

  if (data === "cancel") {
    delete adminState[userId];
    return sendAdminPanel(userId);
  }

  if (data === "add_laptop") {
    adminState[userId] = { action: "awaiting_laptop_name" };
    return bot.sendMessage(userId, "💬 Send me the name of the new laptop:", { reply_markup: { inline_keyboard: [cancelButton] } });
  }

  if (data === "stasis_menu") {
    const customGroups = await db().all(`SELECT * FROM custom_groups ORDER BY id ASC`);
    const buttons = [
      [{ text: "➡️ Send to Normal Group", callback_data: "stasis_to_normal" }],
      [{ text: "➡️ Send to Expert Group", callback_data: "stasis_to_expert" }],
      ...customGroups.map(cg => ([{ text: `➡️ Send to ${cg.name}`, callback_data: `stasis_to_cg_${cg.id}` }])),
      cancelButton
    ];
    return bot.sendMessage(userId, "📦 Stasis — deploy a laptop to a group:", { reply_markup: { inline_keyboard: buttons } });
  }

  if (data === "stasis_to_normal" || data === "stasis_to_expert" || data.startsWith("stasis_to_cg_")) {
    let targetGroup;
    if (data === "stasis_to_normal") targetGroup = "normal";
    else if (data === "stasis_to_expert") targetGroup = "expert";
    else targetGroup = `cg_${data.replace("stasis_to_cg_", "")}`;
    const groupLabel = await getGroupName(targetGroup);
    const stasisLaptops = await db().all(`SELECT * FROM laptops WHERE status = 'stasis'`);
    if (!stasisLaptops.length) { await bot.sendMessage(userId, "📭 No laptops in stasis."); return sendAdminPanel(userId); }
    const buttons = stasisLaptops.map(l => ([{ text: `💻 ${l.name}`, callback_data: `deploy_${targetGroup}_${l.id}` }]));
    buttons.push(cancelButton);
    return bot.sendMessage(userId, `📋 Select a laptop to deploy to ${groupLabel}:`, { reply_markup: { inline_keyboard: buttons } });
  }

  if (data.startsWith("deploy_")) {
    // Format: deploy_<groupType>_<laptopId> — groupType may contain underscores (cg_1)
    const withoutPrefix = data.replace("deploy_", "");
    const lastUnder = withoutPrefix.lastIndexOf("_");
    const targetGroup = withoutPrefix.substring(0, lastUnder);
    const laptopId = parseInt(withoutPrefix.substring(lastUnder + 1));
    const laptop = await db().get(`SELECT * FROM laptops WHERE id = ?`, [laptopId]);
    const groupLabel = await getGroupName(targetGroup);
    await db().run(`UPDATE laptops SET status = 'available', group_type = ? WHERE id = ?`, [targetGroup, laptopId]);
    await bot.sendMessage(userId, `✅ ${laptop.name} deployed to ${groupLabel}.`);
    await logAdminAction(userId, username, "Deploy Laptop", `${laptop.name} → ${groupLabel}`);
    const queueCount = await db().get(`SELECT COUNT(*) as count FROM queue WHERE group_type = ?`, [targetGroup]);
    if (queueCount.count > 0) await askNextInQueue(laptopId, targetGroup);
    return sendAdminPanel(userId);
  }

  if (data === "remove_laptop") {
    adminState[userId] = { action: "awaiting_remove_search" };
    return bot.sendMessage(userId, "🔍 Type a laptop name to search:", { reply_markup: { inline_keyboard: [cancelButton] } });
  }

  if (data.startsWith("remove_") && !data.startsWith("remove_laptop")) {
    const laptopId = parseInt(data.split("_")[1]);
    const laptop = await db().get(`SELECT * FROM laptops WHERE id = ?`, [laptopId]);
    if(!laptop || laptopLocks.has(laptopId))return bot.sendMessage(userId,"⚠️ Laptop missing or busy.");
    if(laptop.advanced_security){try{await rotate(laptop);}catch{return bot.sendMessage(userId,"🔒 Access rotation failed. Action blocked; contact security administrator.");}}
    if (laptop.assigned_to) {
      const assignedUsername = laptop.assigned_username || `User ${laptop.assigned_to}`;
      const targetGroupId = laptop.group_type === "expert" ? EXPERT_GROUP_CHAT_ID : GROUP_CHAT_ID;
      await bot.sendMessage(targetGroupId, `⚠️ ${assignedUsername} has been removed from ${laptop.name}. Please submit your work.`);
      if (laptop.group_type !== "expert") await bot.sendMessage(GROUP_CHAT_ID_2, `⚠️ ${assignedUsername} has been removed from ${laptop.name}. Please submit your work.`);
    }
    await db().run(`UPDATE laptops SET status = 'stasis', group_type = 'stasis', assigned_to = NULL, assigned_username = NULL, assigned_at = NULL WHERE id = ?`, [laptopId]);
    await bot.sendMessage(userId, `✅ ${laptop.name} has been put in stasis.`);
    await logAdminAction(userId, username, "Remove Laptop", laptop.name);
    return sendAdminPanel(userId);
  }

  if (data === 'recover_list') {
    if(!isAdmin)return;
    const rows=await db().all(`SELECT * FROM laptops WHERE status='offline'`);
    return bot.sendMessage(userId,'📋 Select offline laptop:',{reply_markup:{inline_keyboard:[...rows.map(l=>[{text:`💻 ${l.name}`,callback_data:`recover_pick_${l.id}`}]),cancelButton]}});
  }
  if(data.startsWith('recover_pick_')) {
    if(!isAdmin)return;
    const id=Number(data.split('_')[2]);
    return bot.sendMessage(userId,'🛠️ Recover online (requires verified rotation for secured laptops), or release worker now:',{reply_markup:{inline_keyboard:[[{text:'🟢 Recover online',callback_data:`recover_online_${id}`}],[{text:'📤 Force return',callback_data:`recover_return_${id}`}],[{text:'💻 Switch to standard mode',callback_data:`sec_do_deactivate_${id}`}],cancelButton]}});
  }
  if(data.startsWith('recover_online_')||data.startsWith('recover_return_')) {
    if(!isAdmin)return;
    const id=Number(data.split('_')[2]);const l=await db().get(`SELECT * FROM laptops WHERE id=? AND status='offline'`,[id]);
    if(!l||laptopLocks.has(id))return bot.sendMessage(userId,'⚠️ Laptop missing or busy.');
    if(data.startsWith('recover_return_')) {
      if(!l.assigned_to)return bot.sendMessage(userId,'ℹ️ No assigned worker.');
      await handleLaptopReturn(l,null);await logAdminAction(userId,username,'Force Return',l.name);
      return bot.sendMessage(userId,'Worker released. Laptop stays offline if rotation is pending.');
    }
    await db().run(`UPDATE laptops SET offline_reason='agent' WHERE id=?`,[id]);
    if(l.advanced_security) { if(relay.isConnected(l.rustdesk_id))await recoverAgentLaptops(l.rustdesk_id); }
    else await db().run(`UPDATE laptops SET status=CASE WHEN assigned_to IS NOT NULL THEN 'assigned' WHEN group_type='stasis' THEN 'stasis' ELSE 'available' END,offline_reason=NULL,rotation_pending=0 WHERE id=?`,[id]);
    await logAdminAction(userId,username,'Recover Offline',l.name);
    const updated=await db().get(`SELECT status FROM laptops WHERE id=?`,[id]);
    return bot.sendMessage(userId,`${l.name}: ${updated.status}.`);
  }

  if (data === "offline_menu") {
    return bot.sendMessage(userId, "🔌 Offline menu:", {
      reply_markup: {
        inline_keyboard: [
          [{ text: "➕ Add to Offline", callback_data: "add_offline" }],
          [{ text: "♻️ Restore to Stasis", callback_data: "restore_offline" }],
          [{ text: "🟢 Recover / Force Return", callback_data: "recover_list" }],
          cancelButton
        ]
      }
    });
  }

  if (data === "add_offline") {
    const laptops = await db().all(`SELECT * FROM laptops WHERE status != 'offline'`);
    if (!laptops.length) { await bot.sendMessage(userId, "📭 No laptops to put offline."); return sendAdminPanel(userId); }
    const buttons = laptops.map(l => ([{ text: `🔌 ${l.name} (${l.status} - ${l.group_type})`, callback_data: `offline_${l.id}` }]));
    buttons.push(cancelButton);
    return bot.sendMessage(userId, "📋 Select a laptop to put offline:", { reply_markup: { inline_keyboard: buttons } });
  }

  if (data.startsWith("offline_") && !data.startsWith("offline_menu")) {
    const laptopId = parseInt(data.split("_")[1]);
    const laptop = await db().get(`SELECT * FROM laptops WHERE id = ?`, [laptopId]);
    if(!laptop || laptopLocks.has(laptopId))return bot.sendMessage(userId,"⚠️ Laptop missing or busy.");
    if(laptop.advanced_security){try{await rotate(laptop);}catch{return bot.sendMessage(userId,"🔒 Access rotation failed. Action blocked; contact security administrator.");}}
    if (laptop.assigned_to) {
      const assignedUsername = laptop.assigned_username || `User ${laptop.assigned_to}`;
      const targetGroupId = laptop.group_type === "expert" ? EXPERT_GROUP_CHAT_ID : GROUP_CHAT_ID;
      await bot.sendMessage(targetGroupId, `⚠️ ${assignedUsername} has been removed from ${laptop.name}. The laptop is going offline.`);
      if (laptop.group_type !== "expert") await bot.sendMessage(GROUP_CHAT_ID_2, `⚠️ ${assignedUsername} has been removed from ${laptop.name}. The laptop is going offline.`);
    }
    await db().run(`UPDATE laptops SET status = 'offline', offline_reason='manual', assigned_to = NULL, assigned_username = NULL, assigned_at = NULL WHERE id = ?`, [laptopId]);
    await logAdminAction(userId,username,"Put Offline",laptop.name);
    await bot.sendMessage(userId, `✅ ${laptop.name} is now offline.`);
    return sendAdminPanel(userId);
  }

  if (data === "restore_offline") {
    const offlineLaptops = await db().all(`SELECT * FROM laptops WHERE status = 'offline'`);
    if (!offlineLaptops.length) { await bot.sendMessage(userId, "📭 No offline laptops."); return sendAdminPanel(userId); }
    const buttons = offlineLaptops.map(l => ([{ text: `♻️ ${l.name}`, callback_data: `restoreoffline_${l.id}` }]));
    buttons.push(cancelButton);
    return bot.sendMessage(userId, "📋 Select a laptop to restore to stasis:", { reply_markup: { inline_keyboard: buttons } });
  }

  if (data.startsWith("restoreoffline_")) {
    const laptopId = parseInt(data.split("_")[1]);
    const laptop = await db().get(`SELECT * FROM laptops WHERE id = ?`, [laptopId]);
    if(!laptop || laptopLocks.has(laptopId))return bot.sendMessage(userId,"⚠️ Laptop missing or busy.");
    if(laptop.advanced_security){try{await rotate(laptop);}catch{return bot.sendMessage(userId,"🔒 Access rotation failed. Action blocked; contact security administrator.");}}
    await db().run(`UPDATE laptops SET status = 'stasis', offline_reason=NULL, rotation_pending=0, group_type = 'stasis', assigned_to=NULL, assigned_username=NULL, assigned_at=NULL WHERE id = ?`, [laptopId]);
    await logAdminAction(userId,username,"Restore Offline",laptop.name);
    await bot.sendMessage(userId, `✅ ${laptop.name} restored to stasis.`);
    return sendAdminPanel(userId);
  }

  if (data === "transfer_menu") {
    const customGroups = await db().all(`SELECT * FROM custom_groups ORDER BY id ASC`);
    const buttons = [
      [{ text: "👥 Normal Group", callback_data: "transfer_from_normal" }],
      [{ text: "🎓 Expert Group", callback_data: "transfer_from_expert" }],
      ...customGroups.map(cg => ([{ text: `👥 ${cg.name}`, callback_data: `transfer_from_cg_${cg.id}` }])),
      cancelButton
    ];
    return bot.sendMessage(userId, "🔄 Transfer — select source group:", { reply_markup: { inline_keyboard: buttons } });
  }

  if (data.startsWith("transfer_from_")) {
    const fromPart = data.replace("transfer_from_", "");
    let fromGroup;
    if (fromPart === "normal") fromGroup = "normal";
    else if (fromPart === "expert") fromGroup = "expert";
    else fromGroup = `cg_${fromPart.replace("cg_", "")}`;
    const fromLabel = await getGroupName(fromGroup);
    const customGroups = await db().all(`SELECT * FROM custom_groups ORDER BY id ASC`);
    const buttons = [];
    if (fromGroup !== "normal") buttons.push([{ text: "👥 Normal Group", callback_data: `transfer_to_normal_${fromGroup}` }]);
    if (fromGroup !== "expert") buttons.push([{ text: "🎓 Expert Group", callback_data: `transfer_to_expert_${fromGroup}` }]);
    for (const cg of customGroups) {
      if (fromGroup !== `cg_${cg.id}`) {
        buttons.push([{ text: `👥 ${cg.name}`, callback_data: `transfer_to_cg_${cg.id}_${fromGroup}` }]);
      }
    }
    buttons.push(cancelButton);
    return bot.sendMessage(userId, `🔄 Transfer from ${fromLabel} — select destination:`, { reply_markup: { inline_keyboard: buttons } });
  }

  if (data.startsWith("transfer_to_")) {
    const withoutPrefix = data.replace("transfer_to_", "");
    let toGroup, fromGroup;
    if (withoutPrefix.startsWith("normal_")) { toGroup = "normal"; fromGroup = withoutPrefix.replace("normal_", ""); }
    else if (withoutPrefix.startsWith("expert_")) { toGroup = "expert"; fromGroup = withoutPrefix.replace("expert_", ""); }
    else {
      // transfer_to_cg_X_fromGroup — parse carefully
      const match = withoutPrefix.match(/^cg_(\d+)_(.+)$/);
      if (!match) return sendAdminPanel(userId);
      toGroup = `cg_${match[1]}`;
      fromGroup = match[2];
    }
    const fromLabel = await getGroupName(fromGroup);
    const toLabel = await getGroupName(toGroup);
    const laptops = await db().all(`SELECT * FROM laptops WHERE status = 'available' AND (COALESCE(advanced_security,0)=0 OR agent_connected=1) AND group_type = ?`, [fromGroup]);
    if (!laptops.length) { await bot.sendMessage(userId, `📭 No available laptops in ${fromLabel}.`); return sendAdminPanel(userId); }
    adminState[userId] = { action: "transferring", fromGroup, toGroup, selected: [] };
    const buttons = laptops.map(l => ([{ text: `💻 ${l.name}`, callback_data: `tselect_${l.id}` }]));
    buttons.push([{ text: "✅ Confirm Transfer", callback_data: "transfer_confirm" }]);
    buttons.push(cancelButton);
    return bot.sendMessage(userId, `📋 Select laptops to transfer from ${fromLabel} to ${toLabel}:\n\nSelected: none`, { reply_markup: { inline_keyboard: buttons } });
  }

  // Legacy direct transfer callbacks (kept for safety)
  if (data === "transfer_e2n" || data === "transfer_n2e") {
    const fromGroup = data === "transfer_e2n" ? "expert" : "normal";
    const toGroup = data === "transfer_e2n" ? "normal" : "expert";
    const laptops = await db().all(`SELECT * FROM laptops WHERE status = 'available' AND (COALESCE(advanced_security,0)=0 OR agent_connected=1) AND group_type = ?`, [fromGroup]);
    if (!laptops.length) { await bot.sendMessage(userId, `📭 No available laptops in ${fromGroup} group.`); return sendAdminPanel(userId); }
    adminState[userId] = { action: "transferring", fromGroup, toGroup, selected: [] };
    const buttons = laptops.map(l => ([{ text: `💻 ${l.name}`, callback_data: `tselect_${l.id}` }]));
    buttons.push([{ text: "✅ Confirm Transfer", callback_data: "transfer_confirm" }]);
    buttons.push(cancelButton);
    return bot.sendMessage(userId, `📋 Select laptops to transfer from ${fromGroup} to ${toGroup}:\n\nSelected: none`, { reply_markup: { inline_keyboard: buttons } });
  }

  if (data.startsWith("tselect_")) {
    const laptopId = parseInt(data.split("_")[1]);
    if (!adminState[userId] || adminState[userId].action !== "transferring") return;
    const selected = adminState[userId].selected;
    const idx = selected.indexOf(laptopId);
    if (idx === -1) selected.push(laptopId); else selected.splice(idx, 1);
    const laptops = await db().all(`SELECT * FROM laptops WHERE status = 'available' AND (COALESCE(advanced_security,0)=0 OR agent_connected=1) AND group_type = ?`, [adminState[userId].fromGroup]);
    const selectedNames = await Promise.all(selected.map(async id => { const l = await db().get(`SELECT name FROM laptops WHERE id = ?`, [id]); return l ? l.name : id; }));
    const buttons = laptops.map(l => ([{ text: selected.includes(l.id) ? `✅ ${l.name}` : l.name, callback_data: `tselect_${l.id}` }]));
    buttons.push([{ text: "✅ Confirm Transfer", callback_data: "transfer_confirm" }]);
    buttons.push(cancelButton);
    return bot.editMessageText(
      `📋 Select laptops to transfer:\n\nSelected: ${selectedNames.length ? selectedNames.join(", ") : "none"}`,
      { chat_id: userId, message_id: callbackQuery.message.message_id, reply_markup: { inline_keyboard: buttons } }
    );
  }

  if (data === "transfer_confirm") {
    if (!adminState[userId] || adminState[userId].action !== "transferring") return;
    const { fromGroup, toGroup, selected } = adminState[userId];
    delete adminState[userId];
    if (!selected.length) { await bot.sendMessage(userId, "⚠️ No laptops selected."); return sendAdminPanel(userId); }
    const names = [];
    for (const laptopId of selected) {
      const laptop = await db().get(`SELECT * FROM laptops WHERE id = ?`, [laptopId]);
      if(!laptop || laptop.status!=="available" || laptop.group_type!==fromGroup || laptopLocks.has(laptopId))continue;
      await db().run(`UPDATE laptops SET group_type = ? WHERE id = ? AND status='available'`, [toGroup, laptopId]);
      names.push(laptop.name);
      const queueCount = await db().get(`SELECT COUNT(*) as count FROM queue WHERE group_type = ?`, [toGroup]);
      if (queueCount.count > 0) await askNextInQueue(laptopId, toGroup);
    }
    const targetGroupId = await getGroupChatId(toGroup);
    const toLabel = await getGroupName(toGroup);
    if (targetGroupId) {
      await bot.sendMessage(targetGroupId, `🔄 The following laptops have been transferred to this group: ${names.join(", ")}`);
      if (toGroup === "normal") await bot.sendMessage(GROUP_CHAT_ID_2, `🔄 The following laptops have been transferred to this group: ${names.join(", ")}`);
    }
    await bot.sendMessage(userId, `✅ Transferred ${names.join(", ")} to ${toLabel} group.`);
    await logAdminAction(userId, username, "Transfer", `${names.join(", ")} → ${toLabel}`);
    return sendAdminPanel(userId);
  }

  if (data === "force_assign") {
    adminState[userId] = { action: "awaiting_fa_search" };
    return bot.sendMessage(userId, "🔍 Type a name or username to search for a user:", {
      reply_markup: { inline_keyboard: [[{ text: "📋 Pick from Queue", callback_data: "force_assign_queue" }], cancelButton] }
    });
  }

  if (data === "force_assign_queue") {
    const normalQueue = await db().all(`SELECT * FROM queue WHERE group_type = 'normal' ORDER BY id ASC`);
    const expertQueue = await db().all(`SELECT * FROM queue WHERE group_type = 'expert' ORDER BY id ASC`);
    const allQueue = [...normalQueue, ...expertQueue];
    if (!allQueue.length) { await bot.sendMessage(userId, "📭 Queue is empty."); return sendAdminPanel(userId); }
    const buttons = allQueue.map(q => ([{ text: `${q.username || `User ${q.user_id}`} (${q.group_type})`, callback_data: `fa_user_${q.user_id}_${q.group_type}` }]));
    buttons.push(cancelButton);
    return bot.sendMessage(userId, "⚡ Select a user from the queue:", { reply_markup: { inline_keyboard: buttons } });
  }

  if (data.startsWith("fa_user_")) {
    const parts = data.split("_");
    const targetUserId = parseInt(parts[2]);
    const userGroupType = parts.slice(3).join("_");
    const targetUser = await db().get(`SELECT * FROM users WHERE user_id = ?`, [targetUserId]);
    const queueUser = await db().get(`SELECT * FROM queue WHERE user_id = ?`, [targetUserId]);
    const targetUsername = targetUser
      ? (targetUser.username ? `@${targetUser.username}` : targetUser.first_name)
      : (queueUser ? queueUser.username : `User ${targetUserId}`);
    adminState[userId] = { action: "force_assign_select_laptop", targetUserId, targetUsername, userGroupType };
    const laptops = await db().all(`SELECT * FROM laptops WHERE status = 'available' OR status = 'stasis'`);
    if (!laptops.length) { await bot.sendMessage(userId, "📭 No laptops available to assign."); delete adminState[userId]; return sendAdminPanel(userId); }
    const buttons = laptops.map(l => ([{ text: `${l.name} (${l.status} - ${l.group_type})`, callback_data: `fa_laptop_${l.id}` }]));
    buttons.push(cancelButton);
    return bot.sendMessage(userId, `🖥 Select a laptop to assign to ${targetUsername}:`, { reply_markup: { inline_keyboard: buttons } });
  }

  if (data.startsWith("fa_laptop_")) {
    const laptopId = parseInt(data.split("_")[2]);
    if (!adminState[userId] || adminState[userId].action !== "force_assign_select_laptop") return bot.sendMessage(userId, "⚠️ Session expired. Try again.");
    const { targetUserId, targetUsername, userGroupType } = adminState[userId];
    delete adminState[userId];
    const laptop = await db().get(`SELECT * FROM laptops WHERE id = ?`, [laptopId]);
    if(!laptop || !["available","stasis"].includes(laptop.status))return bot.sendMessage(userId,"Laptop no longer available.");
    const existingLaptop = await db().get(`SELECT * FROM laptops WHERE assigned_to = ?`, [targetUserId]);
    if (existingLaptop) {
      const oldGroupId = existingLaptop.group_type === "expert" ? EXPERT_GROUP_CHAT_ID : GROUP_CHAT_ID;
      await handleLaptopReturn(existingLaptop,oldGroupId);
      await bot.sendMessage(oldGroupId, `⚠️ ${targetUsername} has been removed from ${existingLaptop.name}. Please submit your work.`);
      if (existingLaptop.group_type !== "expert") await bot.sendMessage(GROUP_CHAT_ID_2, `⚠️ ${targetUsername} has been removed from ${existingLaptop.name}. Please submit your work.`);
      const queueCount = await db().get(`SELECT COUNT(*) as count FROM queue WHERE group_type = ?`, [existingLaptop.group_type]);
      if (queueCount.count > 0) await askNextInQueue(existingLaptop.id, existingLaptop.group_type);
    }
    await db().run(`DELETE FROM queue WHERE user_id = ?`, [targetUserId]);
    if (pendingChecks[targetUserId]) {
      clearTimeout(pendingChecks[targetUserId].timeout);
      delete pendingChecks[targetUserId];
      delete missedChecks[targetUserId];
    }
    const targetGroupId = await getGroupChatId(userGroupType);
    if(!await assignLaptopToUser(laptop, targetUserId, targetUsername, targetGroupId,true))return bot.sendMessage(userId,"Force assignment failed.");
    await bot.sendMessage(userId, `✅ ${targetUsername} force assigned to ${laptop.name}.`);
    await logAdminAction(userId, username, "Force Assign", `${targetUsername} → ${laptop.name}`);
    return sendAdminPanel(userId);
  }

  // ── DELETE LAPTOP ──
  if (data === "delete_laptop") {
    return bot.sendMessage(userId, "🗑 Delete — filter by status:", {
      reply_markup: {
        inline_keyboard: [
          [{ text: "📦 Stasis", callback_data: "deletelist_stasis" }],
          [{ text: "✅ Available", callback_data: "deletelist_available" }],
          [{ text: "💻 Assigned", callback_data: "deletelist_assigned" }],
          [{ text: "🔌 Offline", callback_data: "deletelist_offline" }],
          [{ text: "🗂 All", callback_data: "deletelist_all" }],
          [{ text: "🔍 Search by Name", callback_data: "deletelist_search" }],
          cancelButton
        ]
      }
    });
  }

  if (data === "deletelist_search") {
    adminState[userId] = { action: "awaiting_delete_search" };
    return bot.sendMessage(userId, "🔍 Type the laptop name to search:", { reply_markup: { inline_keyboard: [cancelButton] } });
  }

  if (data.startsWith("deletelist_")) {
    const statusFilter = data.split("_")[1];
    const laptops = statusFilter === "all"
      ? await db().all(`SELECT * FROM laptops`)
      : await db().all(`SELECT * FROM laptops WHERE status = ?`, [statusFilter]);
    if (!laptops.length) { await bot.sendMessage(userId, `📭 No laptops${statusFilter !== "all" ? ` with status: ${statusFilter}` : ""}.`); return sendAdminPanel(userId); }
    const buttons = laptops.map(l => ([{ text: `🗑 ${l.name} (${l.status} - ${l.group_type})`, callback_data: `confirmdelete_${l.id}` }]));
    buttons.push(cancelButton);
    return bot.sendMessage(userId, `📋 Select a laptop to delete:`, { reply_markup: { inline_keyboard: buttons } });
  }

  if (data.startsWith("confirmdelete_")) {
    const laptopId = parseInt(data.split("_")[1]);
    const laptop = await db().get(`SELECT * FROM laptops WHERE id = ?`, [laptopId]);
    if (!laptop) { await bot.sendMessage(userId, "⚠️ Laptop not found."); return sendAdminPanel(userId); }
    return bot.sendMessage(userId, `⚠️ Are you sure you want to delete ${laptop.name}?`, {
      reply_markup: { inline_keyboard: [[{ text: "✅ Yes, Delete", callback_data: `dodelete_${laptopId}` }, { text: "❌ No, Cancel", callback_data: "cancel" }]] }
    });
  }

  if (data.startsWith("dodelete_") || data.startsWith("override_delete_")) {
    const laptopId = Number(data.split('_').pop());
    const laptop = await db().get(`SELECT * FROM laptops WHERE id = ?`, [laptopId]);
    if(!laptop || laptopLocks.has(laptopId))return bot.sendMessage(userId,"⚠️ Laptop missing or busy.");
    if(laptop.advanced_security && !data.startsWith('override_delete_')){try{await rotate(laptop);}catch{return bot.sendMessage(userId,'⚠️ Rotation failed. Delete registration anyway? Existing RustDesk access may remain valid. Revoke it manually.',{reply_markup:{inline_keyboard:[[{text:'Confirm removal without rotation',callback_data:`override_delete_${laptopId}`}],cancelButton]}});}}
    if(data.startsWith('override_delete_'))await logAdminAction(userId,username,'Delete without verified rotation',laptop.name);
    if (laptop.assigned_to) {
      const targetGroupId = laptop.group_type === "expert" ? EXPERT_GROUP_CHAT_ID : GROUP_CHAT_ID;
      await bot.sendMessage(targetGroupId, `⚠️ ${laptop.assigned_username || `User ${laptop.assigned_to}`} has been removed from ${laptop.name}. The laptop has been deleted.`);
      if (laptop.group_type !== "expert") await bot.sendMessage(GROUP_CHAT_ID_2, `⚠️ ${laptop.assigned_username || `User ${laptop.assigned_to}`} has been removed from ${laptop.name}. The laptop has been deleted.`);
    }
    await db().run(`DELETE FROM laptop_details WHERE laptop_id = ?`, [laptopId]);
    await db().run(`UPDATE agents SET laptop_id=NULL WHERE laptop_id=?`,[laptopId]);
    await db().run(`DELETE FROM laptops WHERE id = ?`, [laptopId]);
    await bot.sendMessage(userId, `✅ ${laptop.name} has been deleted.`);
    await logAdminAction(userId, username, "Delete Laptop", laptop.name);
    return sendAdminPanel(userId);
  }

  // ── STATUS ──
  if (data === "status") {
    const normalAssigned  = await db().all(`SELECT * FROM laptops WHERE status = 'assigned' AND group_type = 'normal'`);
    const expertAssigned  = await db().all(`SELECT * FROM laptops WHERE status = 'assigned' AND group_type = 'expert'`);
    const normalAvailable = await db().all(`SELECT * FROM laptops WHERE status = 'available' AND (COALESCE(advanced_security,0)=0 OR agent_connected=1) AND group_type = 'normal'`);
    const expertAvailable = await db().all(`SELECT * FROM laptops WHERE status = 'available' AND (COALESCE(advanced_security,0)=0 OR agent_connected=1) AND group_type = 'expert'`);
    const stasis          = await db().all(`SELECT * FROM laptops WHERE status = 'stasis'`);
    const offline         = await db().all(`SELECT * FROM laptops WHERE status = 'offline'`);
    const customGroups    = await db().all(`SELECT * FROM custom_groups ORDER BY id ASC`);

    let statusMsg = "📊 LAPTOP STATUS\n\n";
    statusMsg += "💻 Normal — Assigned:\n";
    statusMsg += normalAssigned.length ? normalAssigned.map((l, i) => `${i + 1}. ${l.name} → ${l.assigned_username || `User ${l.assigned_to}`} (${formatLogTime(l.assigned_at)})`).join("\n") + "\n" : "— None\n";
    statusMsg += "\n✅ Normal — Available:\n";
    statusMsg += normalAvailable.length ? normalAvailable.map((l, i) => `${i + 1}. ${l.name}`).join("\n") + "\n" : "— None\n";
    statusMsg += "\n🎓 Expert — Assigned:\n";
    statusMsg += expertAssigned.length ? expertAssigned.map((l, i) => `${i + 1}. ${l.name} → ${l.assigned_username || `User ${l.assigned_to}`} (${formatLogTime(l.assigned_at)})`).join("\n") + "\n" : "— None\n";
    statusMsg += "\n✅ Expert — Available:\n";
    statusMsg += expertAvailable.length ? expertAvailable.map((l, i) => `${i + 1}. ${l.name}`).join("\n") + "\n" : "— None\n";

    for (const cg of customGroups) {
      const groupType = `cg_${cg.id}`;
      const cgAssigned  = await db().all(`SELECT * FROM laptops WHERE status = 'assigned' AND group_type = ?`, [groupType]);
      const cgAvailable = await db().all(`SELECT * FROM laptops WHERE status = 'available' AND (COALESCE(advanced_security,0)=0 OR agent_connected=1) AND group_type = ?`, [groupType]);
      statusMsg += `\n👥 ${cg.name} — Assigned:\n`;
      statusMsg += cgAssigned.length ? cgAssigned.map((l, i) => `${i + 1}. ${l.name} → ${l.assigned_username || `User ${l.assigned_to}`} (${formatLogTime(l.assigned_at)})`).join("\n") + "\n" : "— None\n";
      statusMsg += `\n✅ ${cg.name} — Available:\n`;
      statusMsg += cgAvailable.length ? cgAvailable.map((l, i) => `${i + 1}. ${l.name}`).join("\n") + "\n" : "— None\n";
    }

    statusMsg += "\n📦 In Stasis:\n";
    statusMsg += stasis.length ? stasis.map((l, i) => `${i + 1}. ${l.name}`).join("\n") + "\n" : "— None\n";
    statusMsg += "\n🔌 Offline:\n";
    statusMsg += offline.length ? offline.map((l, i) => `${i + 1}. ${l.name}`).join("\n") + "\n" : "— None\n";

    // Split into chunks if message exceeds Telegram's 4096 char limit
    const chunks = [];
    let current = "";
    for (const line of statusMsg.split("\n")) {
      if ((current + line + "\n").length > 3800) {
        chunks.push(current);
        current = "";
      }
      current += line + "\n";
    }
    if (current) chunks.push(current);
    for (const chunk of chunks) await bot.sendMessage(userId, chunk);
    return sendAdminPanel(userId);
  }

  // ── LAPTOP LOGS ──
  if (data === "logs_menu") {
    adminState[userId] = { action: "awaiting_logs_search" };
    return bot.sendMessage(userId, "📋 Type a laptop name to search logs:", {
      reply_markup: { inline_keyboard: [cancelButton] }
    });
  }

  if (data.startsWith("showlogs_")) {
    const laptopId = parseInt(data.replace("showlogs_", ""));
    const laptop = await db().get(`SELECT * FROM laptops WHERE id = ?`, [laptopId]);
    if (!laptop) { await bot.sendMessage(userId, "⚠️ Laptop not found."); return sendAdminPanel(userId); }
    return bot.sendMessage(userId, `📋 *${escapeMarkdown(laptop.name)}* — Select a time range:`, {
      parse_mode: "Markdown",
      reply_markup: {
        inline_keyboard: [
          [{ text: "📅 Last 3 Days", callback_data: `logs_range_${laptopId}_3` }],
          [{ text: "📅 Last 7 Days", callback_data: `logs_range_${laptopId}_7` }],
          [{ text: "📅 Last 30 Days", callback_data: `logs_range_${laptopId}_30` }],
          [{ text: "🗓️ All Time", callback_data: `logs_range_${laptopId}_0` }],
          [{ text: "🚫 Cancel", callback_data: "cancel" }]
        ]
      }
    });
  }

  if (data.startsWith("logs_range_")) {
    const parts = data.replace("logs_range_", "").split("_");
    const laptopId = parseInt(parts[0]);
    const days = parseInt(parts[1]);
    const laptop = await db().get(`SELECT * FROM laptops WHERE id = ?`, [laptopId]);
    if (!laptop) { await bot.sendMessage(userId, "⚠️ Laptop not found."); return sendAdminPanel(userId); }

    let logs;
    let rangeLabel;
    if (days === 0) {
      logs = await db().all(
        `SELECT * FROM laptop_logs WHERE laptop_id = ? ORDER BY action_time ASC`,
        [laptopId]
      );
      rangeLabel = "All Time";
    } else {
      const since = new Date();
      since.setDate(since.getDate() - days);
      logs = await db().all(
        `SELECT * FROM laptop_logs WHERE laptop_id = ? AND action_time >= ? ORDER BY action_time ASC`,
        [laptopId, since.toISOString()]
      );
      rangeLabel = `Last ${days} Days`;
    }

    if (!logs.length) {
      await bot.sendMessage(userId, `📋 No logs for *${escapeMarkdown(laptop.name)}* (${rangeLabel}).`, { parse_mode: "Markdown" });
      return sendAdminPanel(userId);
    }

    let msg = `📋 *${escapeMarkdown(laptop.name)}* — ${rangeLabel}\n\n`;
    for (const log of logs) {
      const icon = log.action === "assigned" ? "🟢" : "🔴";
      const action = log.action === "assigned" ? "Assigned to" : "Returned by";
      const user = log.username || `User ${log.user_id}`;
      msg += `${icon} ${action}: ${escapeMarkdown(user)}\n`;
      msg += `   🕐 ${formatLogTime(log.action_time)}\n\n`;
    }

    if (msg.length > 4096) {
      const chunks = [];
      let remaining = msg;
      while (remaining.length > 0) {
        chunks.push(remaining.slice(0, 4096));
        remaining = remaining.slice(4096);
      }
      for (const chunk of chunks) await bot.sendMessage(userId, chunk, { parse_mode: "Markdown" });
    } else {
      await bot.sendMessage(userId, msg, { parse_mode: "Markdown" });
    }
    return sendAdminPanel(userId);
  }

  // ── CLEAR QUEUE ──
  // ── GROUP MANAGEMENT ──
  if (data === "group_management") {
    const groups = await db().all(`SELECT * FROM custom_groups ORDER BY id ASC`);
    let msg = "👥 *Group Management*\n\n";
    if (groups.length) {
      msg += groups.map(g => `• ${escapeMarkdown(g.name)} (Chat ID: \`${g.chat_id}\`)`).join("\n");
    } else {
      msg += "No custom groups yet.";
    }
    return bot.sendMessage(userId, msg, {
      parse_mode: "Markdown",
      reply_markup: {
        inline_keyboard: [
          [{ text: "➕ Add New Group", callback_data: "group_add" }],
          [{ text: "🗑 Remove Group", callback_data: "group_remove" }],
          cancelButton
        ]
      }
    });
  }

  if (data === "group_add") {
    adminState[userId] = { action: "awaiting_group_name" };
    return bot.sendMessage(userId, "📝 Enter a name for the new group:", { reply_markup: { inline_keyboard: [cancelButton] } });
  }

  if (data === "group_remove") {
    const groups = await db().all(`SELECT * FROM custom_groups ORDER BY id ASC`);
    if (!groups.length) { await bot.sendMessage(userId, "📭 No custom groups to remove."); return sendAdminPanel(userId); }
    const buttons = groups.map(g => ([{ text: `🗑 ${g.name}`, callback_data: `group_delete_${g.id}` }]));
    buttons.push(cancelButton);
    return bot.sendMessage(userId, "📋 Select a group to remove:", { reply_markup: { inline_keyboard: buttons } });
  }

  if (data.startsWith("group_delete_") && !data.startsWith("group_confirm_delete_")) {
    const groupId = parseInt(data.replace("group_delete_", ""));
    const group = await db().get(`SELECT * FROM custom_groups WHERE id = ?`, [groupId]);
    if (!group) { await bot.sendMessage(userId, "⚠️ Group not found."); return sendAdminPanel(userId); }
    return bot.sendMessage(userId, `⚠️ Remove group "${group.name}"?\n\nAll laptops in this group will be moved to stasis and the queue will be cleared.`, {
      reply_markup: {
        inline_keyboard: [[
          { text: "✅ Yes, Remove", callback_data: `group_confirm_delete_${groupId}` },
          { text: "❌ Cancel", callback_data: "cancel" }
        ]]
      }
    });
  }

  if (data.startsWith("group_confirm_delete_")) {
    const groupId = parseInt(data.replace("group_confirm_delete_", ""));
    const group = await db().get(`SELECT * FROM custom_groups WHERE id = ?`, [groupId]);
    if (!group) { await bot.sendMessage(userId, "⚠️ Group not found."); return sendAdminPanel(userId); }
    const groupType = `cg_${groupId}`;
    const active=await db().get(`SELECT id FROM laptops WHERE group_type=? AND (assigned_to IS NOT NULL OR advanced_security=1)`,[groupType]);
    if(active)return bot.sendMessage(userId,"Move assigned or secured laptops individually before deleting this group.");
    await db().run(`UPDATE laptops SET status = 'stasis', group_type = 'stasis', assigned_to = NULL, assigned_username = NULL, assigned_at = NULL WHERE group_type = ?`, [groupType]);
    await db().run(`DELETE FROM queue WHERE group_type = ?`, [groupType]);
    await db().run(`DELETE FROM custom_groups WHERE id = ?`, [groupId]);
    await bot.sendMessage(userId, `✅ Group "${group.name}" removed. All laptops moved to stasis.`);
    await logAdminAction(userId, username, "Remove Group", group.name);
    return sendAdminPanel(userId);
  }

  if (data === "clear_queue") {
    return bot.sendMessage(userId, "⚠️ Are you sure you want to clear the entire queue? This cannot be undone.", {
      reply_markup: {
        inline_keyboard: [
          [{ text: "✅ Yes, Clear Queue", callback_data: "clear_queue_confirm" }, { text: "❌ Cancel", callback_data: "cancel" }]
        ]
      }
    });
  }

  if (data === "clear_queue_confirm") {
    await db().run(`DELETE FROM queue`);
    for (const uid of Object.keys(pendingChecks)) {
      clearTimeout(pendingChecks[uid].timeout);
      delete pendingChecks[uid];
      delete missedChecks[uid];
    }
    await bot.sendMessage(userId, "✅ Queue has been cleared.");
    await logAdminAction(userId, username, "Clear Queue", "All queues cleared");
    return sendAdminPanel(userId);
  }

  // ── 24H WORKERS ──
  if (data === "logs_24h") {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const workers = await db().all(
      `SELECT l.name as laptop_name, l.assigned_username, l.assigned_to, l.assigned_at
       FROM laptops l
       WHERE l.status = 'assigned' AND l.assigned_at IS NOT NULL`,
    );
    const longWorkers = workers.filter(w => {
      if (!w.assigned_at) return false;
      const assignedDate = new Date(w.assigned_at);
      return !isNaN(assignedDate) && assignedDate < new Date(cutoff);
    });
    if (!longWorkers.length) {
      await bot.sendMessage(userId, "✅ No workers have been on a laptop for more than 24 hours.");
      return sendAdminPanel(userId);
    }
    let msg = "🕐 *WORKERS ON FOR 24h+*\n\n";
    for (const w of longWorkers) {
      const assignedDate = new Date(w.assigned_at);
      const hoursOn = Math.floor((Date.now() - assignedDate.getTime()) / (1000 * 60 * 60));
      msg += `👤 ${escapeMarkdown(w.assigned_username || `User ${w.assigned_to}`)}\n`;
      msg += `💻 ${escapeMarkdown(w.laptop_name)}\n`;
      msg += `🕐 Requested: ${formatLogTime(assignedDate.toISOString())}\n`;
      msg += `⏱ On for: ~${hoursOn}h\n\n`;
    }
    await bot.sendMessage(userId, msg, { parse_mode: "Markdown" });
    return sendAdminPanel(userId);
  }

  // ════════════════════════════════════════════════
  // 🔐 SECURITY MENU
  // ════════════════════════════════════════════════

  if (data === "security_menu") {
    return bot.sendMessage(userId, "🔐 Security Panel:", {
      reply_markup: {
        inline_keyboard: [
          [{ text: "🔗 Link Agent to Laptop", callback_data: "sec_link_agent" }],
          [{ text: "🛡 Activate Advanced Security", callback_data: "sec_activate" }],
          [{ text: "🔓 Deactivate Advanced Security", callback_data: "sec_deactivate" }],
          [{ text: "📡 Live Agent Status", callback_data: "sec_status" }],
          [{ text: "🔑 Password Search", callback_data: "sec_password_search" }],
          cancelButton
        ]
      }
    });
  }

  if (data === "sec_password_search") {
    adminState[userId] = { action: "awaiting_password_search" };
    return bot.sendMessage(userId, "🔍 Type a laptop name to search:", { reply_markup: { inline_keyboard: [cancelButton] } });
  }

  if (data.startsWith("showpw_")) {
    const laptopId = parseInt(data.replace("showpw_", ""));
    const l = await db().get(`SELECT * FROM laptops WHERE id = ?`, [laptopId]);
    const online = l.rustdesk_id && relay.isConnected(l.rustdesk_id) ? "🟢" : "🔴";
    const msg = `${online} *${escapeMarkdown(l.name)}*\n🆔 ID: \`${l.rustdesk_id || "not linked"}\`\n🔑 Password: \`${l.rustdesk_password || "unknown"}\``;
    await bot.sendMessage(userId, msg, { parse_mode: "Markdown" });
    await logAdminAction(userId, username, "View Password", l.name);
    return sendAdminPanel(userId);
  }

  if (data === "sec_status") {
    const connectedAgents = relay.getConnectedAgents();
    const allSecureLaptops = await db().all(`SELECT * FROM laptops WHERE rustdesk_id IS NOT NULL`);
    let msg = "📡 LIVE AGENT STATUS\n\n";
    if (!connectedAgents.length && !allSecureLaptops.length) msg += "No agents connected and no laptops with advanced security.";
    if (connectedAgents.length) {
      msg += "🟢 Connected Agents:\n";
      for (const agent of connectedAgents) {
        const laptop = await db().get(`SELECT * FROM laptops WHERE rustdesk_id = ?`, [agent.rustdesk_id]);
        const laptopLabel = laptop ? escapeMarkdown(laptop.name) : "⚠️ Not linked to a laptop";
        msg += `• ID: \`${agent.rustdesk_id}\`\n  Laptop: ${laptopLabel}\n  Last seen: ${agent.lastSeen || (await db().get(`SELECT last_seen FROM agents WHERE rustdesk_id=?`, [agent.rustdesk_id]))?.last_seen || "Unknown"}\n\n`;
      }
    }
    const offlineSecure = allSecureLaptops.filter(l => !relay.isConnected(l.rustdesk_id));
    if (offlineSecure.length) {
      msg += "🔴 Offline (Advanced Security laptops not connected):\n";
      for (const l of offlineSecure) msg += `• ${escapeMarkdown(l.name)} (ID: \`${l.rustdesk_id || "unknown"}\`)\n`;
    }
    for(let i=0;i<msg.length;i+=3500)await bot.sendMessage(userId,msg.slice(i,i+3500).replace(/`/g,""));
    return bot.sendMessage(userId, "🔐 Security Panel:", {
      reply_markup: {
        inline_keyboard: [
          [{ text: "🔗 Link Agent to Laptop", callback_data: "sec_link_agent" }],
          [{ text: "🛡 Activate Advanced Security", callback_data: "sec_activate" }],
          [{ text: "🔓 Deactivate Advanced Security", callback_data: "sec_deactivate" }],
          [{ text: "📡 Live Agent Status", callback_data: "sec_status" }],
          cancelButton
        ]
      }
    });
  }
if (data === "sec_link_agent") {
    const connectedAgents = relay.getConnectedAgents();
    if (!connectedAgents.length) {
      await bot.sendMessage(userId, "⚠️ No agents currently connected. Make sure the agent program is running on the laptop.");
      return sendAdminPanel(userId);
    }
    return bot.sendMessage(userId, "🔗 Link Agent to Laptop:", {
      reply_markup: {
        inline_keyboard: [
          [{ text: "🔓 Unlinked Agents", callback_data: "sec_show_unlinked" }],
          [{ text: "🔗 Linked Agents", callback_data: "sec_show_linked" }],
          cancelButton
        ]
      }
    });
  }

  if (data === "sec_show_unlinked") {
    const connectedAgents = relay.getConnectedAgents();
    const buttons = [];
    for (const agent of connectedAgents) {
      const existingLink = await db().get(`SELECT name FROM laptops WHERE rustdesk_id = ?`, [agent.rustdesk_id]);
      if (!existingLink) {
        buttons.push([{ text: `🔓 ${agent.rustdesk_id}`, callback_data: `sec_pick_agent_${agent.rustdesk_id}` }]);
      }
    }
    if (!buttons.length) { await bot.sendMessage(userId, "✅ All agents are already linked."); return sendAdminPanel(userId); }
    buttons.push(cancelButton);
    return bot.sendMessage(userId, "📋 Select an unlinked agent:", { reply_markup: { inline_keyboard: buttons } });
  }

  if (data === "sec_show_linked") {
    const connectedAgents = relay.getConnectedAgents();
    const buttons = [];
    for (const agent of connectedAgents) {
      const existingLink = await db().get(`SELECT name FROM laptops WHERE rustdesk_id = ?`, [agent.rustdesk_id]);
      if (existingLink) {
        buttons.push([{ text: `🔗 ${agent.rustdesk_id} → ${existingLink.name}`, callback_data: `sec_pick_agent_${agent.rustdesk_id}` }]);
      }
    }
    if (!buttons.length) { await bot.sendMessage(userId, "⚠️ No linked agents found."); return sendAdminPanel(userId); }
    buttons.push(cancelButton);
    return bot.sendMessage(userId, "📋 Select a linked agent to relink:", { reply_markup: { inline_keyboard: buttons } });
  }

  if (data.startsWith("sec_pick_agent_")) {
    const rustdesk_id = data.replace("sec_pick_agent_", "");
    adminState[userId] = { action: "awaiting_security_name", rustdesk_id };
    return bot.sendMessage(userId,
      `🔗 Linking agent \`${rustdesk_id}\`\n\nType part of the laptop name to search:`,
      { parse_mode: "Markdown", reply_markup: { inline_keyboard: [cancelButton] } }
    );
  }

  if (data.startsWith("sec_pick_laptop_")) {
    const parts = data.replace("sec_pick_laptop_", "").split("_");
    const laptopId = parseInt(parts[0]);
    const rustdesk_id = parts.slice(1).join("_");
    const laptop = await db().get(`SELECT * FROM laptops WHERE id = ?`, [laptopId]);
    if(!laptop || !relay.isConnected(rustdesk_id) || laptop.assigned_to || laptop.advanced_security)return bot.sendMessage(userId,"Cannot link an assigned or secured laptop, or offline agent.");
    const prior=await db().get(`SELECT id FROM laptops WHERE rustdesk_id=? AND id<>?`,[rustdesk_id,laptop.id]);
    if(prior)return bot.sendMessage(userId,"Agent already linked to another laptop; unlink manually after verification.");
    await db().run(`UPDATE agents SET laptop_id=NULL WHERE laptop_id=?`,[laptop.id]);
    await db().run(`UPDATE laptops SET rustdesk_id = ?, agent_connected = 1 WHERE id = ?`, [rustdesk_id, laptop.id]);
    await db().run(`UPDATE agents SET laptop_id = ? WHERE rustdesk_id = ?`, [laptop.id, rustdesk_id]);
    await bot.sendMessage(userId,
      `✅ Agent \`${rustdesk_id}\` linked to *${escapeMarkdown(laptop.name)}*.\n\nNow activate advanced security from the Security menu.`,
      { parse_mode: "Markdown" }
    );
    await logAdminAction(userId, username, "Link Agent", `${rustdesk_id} → ${laptop.name}`);
    return sendAdminPanel(userId);
  }

  if (data === "sec_activate") {
    const laptops = await db().all(`SELECT * FROM laptops WHERE rustdesk_id IS NOT NULL AND advanced_security = 0`);
    if (!laptops.length) { await bot.sendMessage(userId, "⚠️ No laptops with a linked agent available to activate. Link an agent first."); return sendAdminPanel(userId); }
    const buttons = laptops.map(l => {
      const online = relay.isConnected(l.rustdesk_id) ? "🟢" : "🔴";
      return [{ text: `${online} ${l.name} (${l.rustdesk_id})`, callback_data: `sec_do_activate_${l.id}` }];
    });
    buttons.push(cancelButton);
    return bot.sendMessage(userId, "📋 Select a laptop to activate advanced security:", { reply_markup: { inline_keyboard: buttons } });
  }

  if (data.startsWith("sec_do_activate_")) {
    const laptopId = parseInt(data.replace("sec_do_activate_", ""));
    const laptop = await db().get(`SELECT * FROM laptops WHERE id = ?`, [laptopId]);
    if (!laptop || !laptop.rustdesk_id) { await bot.sendMessage(userId, "⚠️ Laptop not found or no agent linked."); return sendAdminPanel(userId); }
    await bot.sendMessage(userId, `🤝 Sending handshake to ${laptop.name}...`);
    if (!relay.isConnected(laptop.rustdesk_id)) {
      await bot.sendMessage(userId, `❌ Agent for ${laptop.name} is not connected. Make sure the program is running on that laptop.`);
      return sendAdminPanel(userId);
    }
    try {
      await relay.handshake(laptop.rustdesk_id);
      await db().run(`UPDATE laptops SET advanced_security = 1 WHERE id = ?`, [laptopId]);
      await bot.sendMessage(userId,
        `✅ Handshake successful!\n\n🔐 Advanced security activated for *${escapeMarkdown(laptop.name)}*.\n\nFrom now on, users assigned this laptop will receive RustDesk credentials via DM.`,
        { parse_mode: "Markdown" }
      );
      await logAdminAction(userId, username, "Activate Security", laptop.name);
    } catch (err) {
      await bot.sendMessage(userId, `❌ Handshake failed for ${escapeMarkdown(laptop.name)}: ${err.message}\n\nCheck the agent is running correctly.`);
    }
    return sendAdminPanel(userId);
  }

  if (data === "sec_deactivate") {
    adminState[userId] = { action: "awaiting_deactivate_search" };
    return bot.sendMessage(userId, "🔍 Type a laptop name to search:", { reply_markup: { inline_keyboard: [cancelButton] } });
  }

  if (data.startsWith("sec_do_deactivate_")) {
    const id=Number(data.split('_').pop());
    const l=await db().get(`SELECT * FROM laptops WHERE id=?`,[id]);if(!l)return;
    return bot.sendMessage(userId,`⚠️ Switch ${l.name} to standard mode? Automatic password rotation will stop. Existing access may remain valid; verify or change credentials manually.`,{reply_markup:{inline_keyboard:[[{text:'✅ Confirm standard mode',callback_data:`standard_confirm_${id}`}],cancelButton]}});
  }
  if(data.startsWith('standard_confirm_')) {
    const id=Number(data.split('_').pop());if(laptopLocks.has(id))return bot.sendMessage(userId,'⏳ Laptop busy.');
    const l=await db().get(`SELECT * FROM laptops WHERE id=?`,[id]);if(!l)return;
    await logAdminAction(userId,username,'Switch to Standard (manual credential responsibility)',l.name);
    await db().run(`UPDATE laptops SET advanced_security=0,rotation_pending=0,status=CASE WHEN status='offline' AND offline_reason='agent' THEN CASE WHEN assigned_to IS NOT NULL THEN 'assigned' WHEN group_type='stasis' THEN 'stasis' ELSE 'available' END ELSE status END,offline_reason=CASE WHEN offline_reason='agent' THEN NULL ELSE offline_reason END WHERE id=?`,[id]);
    return bot.sendMessage(userId,'💻 Standard mode enabled. Verify credentials manually.');
  }

  // ── AUDIT LOG (super admins only) ──
  if (data === "audit_log") {
    if (!SUPER_ADMIN_IDS.includes(userId)) return;
    const admins = await db().all(
      `SELECT DISTINCT admin_id, admin_username FROM admin_logs ORDER BY admin_username ASC`
    );
    if (!admins.length) {
      await bot.sendMessage(userId, "📜 No admin activity logged yet.");
      return sendAdminPanel(userId);
    }
    const buttons = admins.map(a => ([{ text: `@${a.admin_username || `User ${a.admin_id}`}`, callback_data: `auditadmin_${a.admin_id}` }]));
    buttons.push(cancelButton);
    return bot.sendMessage(userId, "📜 Audit Log — select an admin:", { reply_markup: { inline_keyboard: buttons } });
  }

  if (data.startsWith("auditadmin_")) {
    if (!SUPER_ADMIN_IDS.includes(userId)) return;
    const targetAdminId = parseInt(data.replace("auditadmin_", ""));
    const admin = await db().get(`SELECT admin_username FROM admin_logs WHERE admin_id = ? LIMIT 1`, [targetAdminId]);
    const adminLabel = admin ? `@${admin.admin_username}` : `User ${targetAdminId}`;
    return bot.sendMessage(userId, `📜 ${adminLabel} — select time range:`, {
      reply_markup: {
        inline_keyboard: [
          [{ text: "📅 Today", callback_data: `auditrange_today_${targetAdminId}` }],
          [{ text: "📅 Yesterday", callback_data: `auditrange_yesterday_${targetAdminId}` }],
          [{ text: "📅 Past 7 Days", callback_data: `auditrange_7days_${targetAdminId}` }],
          [{ text: "📅 Past 14 Days", callback_data: `auditrange_14days_${targetAdminId}` }],
          [{ text: "📅 Pick a Date", callback_data: `auditrange_pickdate_${targetAdminId}` }],
          cancelButton
        ]
      }
    });
  }

  if (data.startsWith("auditrange_")) {
    if (!SUPER_ADMIN_IDS.includes(userId)) return;
    const withoutPrefix = data.replace("auditrange_", "");
    const lastUnder = withoutPrefix.lastIndexOf("_");
    const range = withoutPrefix.substring(0, lastUnder);
    const targetAdminId = parseInt(withoutPrefix.substring(lastUnder + 1));

    if (range === "pickdate") {
      adminState[userId] = { action: "awaiting_audit_date", targetAdminId };
      return bot.sendMessage(userId, "📅 Enter a date (YYYY-MM-DD):", { reply_markup: { inline_keyboard: [cancelButton] } });
    }

    const now = new Date();
    let fromDate;
    if (range === "today") {
      fromDate = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
    } else if (range === "yesterday") {
      const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
      fromDate = y.toISOString();
      const toDate = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
      const logs = await db().all(
        `SELECT * FROM admin_logs WHERE admin_id = ? AND timestamp >= ? AND timestamp < ? ORDER BY timestamp ASC`,
        [targetAdminId, fromDate, toDate]
      );
      return sendAuditResults(userId, logs, `Yesterday`);
    } else if (range === "7days") {
      fromDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    } else if (range === "14days") {
      fromDate = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
    }

    const logs = await db().all(
      `SELECT * FROM admin_logs WHERE admin_id = ? AND timestamp >= ? ORDER BY timestamp ASC`,
      [targetAdminId, fromDate]
    );
    const rangeLabel = range === "today" ? "Today" : range === "7days" ? "Past 7 Days" : "Past 14 Days";
    return sendAuditResults(userId, logs, rangeLabel);
  }

});

// ─── KEEP ALIVE SERVER ───────────────────────────────────────────────────────
const http = require("http");
http.createServer((req, res) => {
  res.writeHead(200);
  res.end("Bot is running");
}).listen(process.env.PORT || 3000);

ready.then(()=>{setInterval(async()=>{try{for(const a of relay.getConnectedAgents())await recoverAgentLaptops(a.rustdesk_id);}catch(e){console.error('Recovery scan',e.message);}},30000).unref();return bot.startPolling();}).catch(e=>{console.error("Startup failed",e.message);process.exit(1)});
bot.on("polling_error", (err) => { console.log("Polling error:", err.message); });
process.on("unhandledRejection", (err) => { console.log("Unhandled rejection:", err.message); });
