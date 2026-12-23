import { pool } from '../db.js';
import { ensureBaseSchema } from '../schema.js';

async function hasColumn(conn, table, column) {
  const [rows] = await conn.query(
    'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1',
    [table, column]
  );
  return rows.length > 0;
}

async function hasIndex(conn, table, index) {
  const [rows] = await conn.query(
    'SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1',
    [table, index]
  );
  return rows.length > 0;
}

async function addColumn(conn, table, column, ddl) {
  if (!(await hasColumn(conn, table, column))) {
    await conn.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${ddl}`);
  }
}

async function addIndex(conn, table, index, columns) {
  if (!(await hasIndex(conn, table, index))) {
    await conn.query(`ALTER TABLE \`${table}\` ADD INDEX \`${index}\` (${columns})`);
  }
}

/**
 * Ordered, idempotent migrations. Each one checks the live schema first, so they are safe
 * on a fresh install AND on a database that was patched by hand in the past.
 */
const MIGRATIONS = [
  {
    id: '001_columns_used_by_code',
    async up(conn) {
      await addColumn(conn, 'users', 'allowed_menus', 'TEXT NULL');
      await addColumn(conn, 'screens', 'wake_requested', 'TINYINT(1) NOT NULL DEFAULT 0');
      await addColumn(conn, 'media_assets', 'aspect_ratio', "VARCHAR(10) NOT NULL DEFAULT '16:9'");
      await addColumn(conn, 'campaigns', 'qr_url', 'VARCHAR(500) DEFAULT NULL');
      await addColumn(conn, 'campaigns', 'qr_label', 'VARCHAR(120) DEFAULT NULL');
    },
  },
  {
    id: '002_audit_and_playback_tables',
    async up(conn) {
      // Allow every module to be audited (was a 5-value ENUM).
      await conn.query('ALTER TABLE `activity_events` MODIFY `action_type` VARCHAR(30) NOT NULL');
      await conn.query(`CREATE TABLE IF NOT EXISTS \`playback_logs\` (
        \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
        \`screen_id\` VARCHAR(50) NOT NULL,
        \`media_id\` VARCHAR(50) NOT NULL,
        \`started_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX \`idx_playback_screen_time\` (\`screen_id\`, \`started_at\`),
        INDEX \`idx_playback_media\` (\`media_id\`, \`started_at\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    },
  },
  {
    id: '003_performance_indexes',
    async up(conn) {
      await addIndex(conn, 'playlist_items', 'idx_pi_playlist_order', '`playlist_id`, `order_index`');
      await addIndex(conn, 'campaign_targets', 'idx_ct_campaign', '`campaign_id`');
      await addIndex(conn, 'campaign_targets', 'idx_ct_target', '`target_type`, `target_id`');
      await addIndex(conn, 'campaigns', 'idx_campaign_active', '`status`, `start_date`, `end_date`');
      await addIndex(conn, 'screens', 'idx_screens_playlist', '`assigned_playlist_id`');
      await addIndex(conn, 'activity_events', 'idx_activity_created', '`created_at`');
    },
  },
  {
    id: '004_device_pairing_requests',
    async up(conn) {
      await conn.query(`CREATE TABLE IF NOT EXISTS \`pairing_requests\` (
        \`code\` VARCHAR(10) NOT NULL PRIMARY KEY,
        \`screen_id\` VARCHAR(50) DEFAULT NULL,
        \`expires_at\` DATETIME NOT NULL,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    },
  },
  {
    id: '005_remote_control_commands',
    async up(conn) {
      await conn.query(`CREATE TABLE IF NOT EXISTS \`device_commands\` (
        \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
        \`screen_id\` VARCHAR(50) NOT NULL,
        \`command\` VARCHAR(30) NOT NULL,
        \`payload\` TEXT NULL,
        \`status\` VARCHAR(10) NOT NULL DEFAULT 'pending',
        \`created_by\` VARCHAR(100) NOT NULL DEFAULT '',
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`sent_at\` DATETIME NULL,
        \`done_at\` DATETIME NULL,
        \`expires_at\` DATETIME NOT NULL,
        INDEX \`idx_cmd_screen_status\` (\`screen_id\`, \`status\`),
        INDEX \`idx_cmd_created\` (\`created_at\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await addColumn(conn, 'pairing_requests', 'ip_address', 'VARCHAR(45) NULL');
      await addColumn(conn, 'pairing_requests', 'user_agent', 'VARCHAR(255) NULL');
    },
  },
  {
    id: '006_dypiu_os_config',
    async up(conn) {
      await conn.query(`CREATE TABLE IF NOT EXISTS \`os_config\` (
        \`id\` TINYINT NOT NULL PRIMARY KEY,
        \`config\` MEDIUMTEXT NOT NULL,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    },
  },
  {
    id: '007_tv_notices',
    async up(conn) {
      await conn.query(`CREATE TABLE IF NOT EXISTS \`tv_notices\` (
        \`id\` VARCHAR(50) NOT NULL PRIMARY KEY,
        \`message\` VARCHAR(500) NOT NULL,
        \`level\` VARCHAR(12) NOT NULL DEFAULT 'info',
        \`is_active\` TINYINT(1) NOT NULL DEFAULT 1,
        \`starts_at\` DATETIME NULL,
        \`ends_at\` DATETIME NULL,
        \`created_by\` VARCHAR(255) NULL,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX \`idx_notice_active\` (\`is_active\`, \`starts_at\`, \`ends_at\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    },
  },
  {
    id: '008_group_playback_clock',
    async up(conn) {
      // A common epoch lets all players derive the same playlist item from
      // server time instead of starting independent per-TV timers.
      await addColumn(conn, 'screen_groups', 'sync_epoch_ms', 'BIGINT NOT NULL DEFAULT 0');
      await conn.query(
        'UPDATE screen_groups SET sync_epoch_ms = UNIX_TIMESTAMP(updated_at) * 1000 WHERE sync_epoch_ms = 0'
      );
    },
  },
  {
    id: '009_drop_dummy_avatar_urls',
    async up(conn) {
      // Seed data shipped with fake third-party avatar URLs (pravatar.cc). Those were never
      // real profile photos, so clear any avatar that is not an upload we serve ourselves.
      await conn.query(
        "UPDATE users SET avatar_url = NULL WHERE avatar_url IS NOT NULL AND avatar_url NOT LIKE '/uploads/%'"
      );
    },
  },
  {
    id: '010_smartcast',
    async up(conn) {
      // Smart Cast: casting is opt-in per screen; capability is reported by the device itself.
      await addColumn(conn, 'screens', 'casting_enabled', 'TINYINT(1) NOT NULL DEFAULT 0');
      await addColumn(conn, 'screens', 'casting_report', 'TEXT NULL');
      await conn.query(`CREATE TABLE IF NOT EXISTS \`faculty_profiles\` (
        \`user_id\` VARCHAR(50) NOT NULL PRIMARY KEY,
        \`faculty_id\` VARCHAR(50) NOT NULL DEFAULT '',
        \`department\` VARCHAR(120) NOT NULL DEFAULT '',
        \`subject\` VARCHAR(120) NOT NULL DEFAULT '',
        \`default_screen_id\` VARCHAR(50) NULL,
        \`can_cast\` TINYINT(1) NOT NULL DEFAULT 1,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await conn.query(`CREATE TABLE IF NOT EXISTS \`timetable_entries\` (
        \`id\` VARCHAR(50) NOT NULL PRIMARY KEY,
        \`faculty_user_id\` VARCHAR(50) NOT NULL,
        \`screen_id\` VARCHAR(50) NOT NULL,
        \`department\` VARCHAR(120) NOT NULL DEFAULT '',
        \`subject\` VARCHAR(120) NOT NULL DEFAULT '',
        \`class_label\` VARCHAR(80) NOT NULL DEFAULT '',
        \`day_of_week\` TINYINT NOT NULL,
        \`start_time\` TIME NOT NULL,
        \`end_time\` TIME NOT NULL,
        \`status\` ENUM('Active','Cancelled') NOT NULL DEFAULT 'Active',
        \`notes\` VARCHAR(255) NOT NULL DEFAULT '',
        \`created_by\` VARCHAR(100) NOT NULL DEFAULT '',
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX \`idx_tt_faculty\` (\`faculty_user_id\`, \`day_of_week\`),
        INDEX \`idx_tt_screen\` (\`screen_id\`, \`day_of_week\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await conn.query(`CREATE TABLE IF NOT EXISTS \`lectures\` (
        \`id\` VARCHAR(50) NOT NULL PRIMARY KEY,
        \`timetable_entry_id\` VARCHAR(50) NULL,
        \`faculty_user_id\` VARCHAR(50) NOT NULL,
        \`screen_id\` VARCHAR(50) NOT NULL,
        \`department\` VARCHAR(120) NOT NULL DEFAULT '',
        \`subject\` VARCHAR(120) NOT NULL DEFAULT '',
        \`class_label\` VARCHAR(80) NOT NULL DEFAULT '',
        \`lecture_date\` DATE NOT NULL,
        \`start_at\` DATETIME NOT NULL,
        \`end_at\` DATETIME NOT NULL,
        \`status\` ENUM('Scheduled','Ongoing','Completed','Cancelled','Missed') NOT NULL DEFAULT 'Scheduled',
        \`cancel_reason\` VARCHAR(255) NOT NULL DEFAULT '',
        \`reminded_at\` DATETIME NULL,
        \`created_by\` VARCHAR(100) NOT NULL DEFAULT '',
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY \`uq_lecture_slot\` (\`timetable_entry_id\`, \`lecture_date\`),
        INDEX \`idx_lecture_faculty\` (\`faculty_user_id\`, \`lecture_date\`),
        INDEX \`idx_lecture_screen\` (\`screen_id\`, \`lecture_date\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await conn.query(`CREATE TABLE IF NOT EXISTS \`cast_sessions\` (
        \`id\` VARCHAR(50) NOT NULL PRIMARY KEY,
        \`screen_id\` VARCHAR(50) NOT NULL,
        \`faculty_user_id\` VARCHAR(50) NOT NULL,
        \`lecture_id\` VARCHAR(50) NULL,
        \`status\` ENUM('Waiting','Connecting','Live','Ended','Failed') NOT NULL DEFAULT 'Waiting',
        \`end_reason\` VARCHAR(120) NOT NULL DEFAULT '',
        \`started_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`ended_at\` DATETIME NULL,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX \`idx_cast_screen\` (\`screen_id\`, \`status\`),
        INDEX \`idx_cast_faculty\` (\`faculty_user_id\`, \`started_at\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await conn.query(`CREATE TABLE IF NOT EXISTS \`cast_logs\` (
        \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
        \`session_id\` VARCHAR(50) NULL,
        \`screen_id\` VARCHAR(50) NULL,
        \`faculty_user_id\` VARCHAR(50) NULL,
        \`action\` VARCHAR(60) NOT NULL,
        \`detail\` VARCHAR(255) NOT NULL DEFAULT '',
        \`actor\` VARCHAR(100) NOT NULL DEFAULT '',
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX \`idx_castlog_created\` (\`created_at\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    },
  },
  {
    id: '011_cast_reminder_channels',
    async up(conn) {
      // One stamp per reminder channel so every channel fires exactly once per lecture,
      // independently of the others (the in-app reminder keeps using reminded_at).
      for (const col of ['tv_cue_soon_at', 'tv_cue_now_at', 'notify_email_at', 'notify_push_at']) {
        await addColumn(conn, 'lectures', col, 'DATETIME NULL');
      }
      // Browser push endpoints, one row per browser a faculty member subscribed from.
      await conn.query(`CREATE TABLE IF NOT EXISTS \`push_subscriptions\` (
        \`id\` VARCHAR(50) NOT NULL PRIMARY KEY,
        \`user_id\` VARCHAR(50) NOT NULL,
        \`endpoint\` VARCHAR(500) NOT NULL,
        \`p256dh\` VARCHAR(255) NOT NULL DEFAULT '',
        \`auth\` VARCHAR(255) NOT NULL DEFAULT '',
        \`user_agent\` VARCHAR(160) NOT NULL DEFAULT '',
        \`fails\` INT NOT NULL DEFAULT 0,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY \`uq_push_endpoint\` (\`endpoint\`(255)),
        INDEX \`idx_push_user\` (\`user_id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    },
  },
  {
    id: '012_optional_classroom_display',
    async up(conn) {
      // A real timetable sheet names far more rooms than the campus has registered displays, so a
      // slot may now carry a typed classroom ("Room 575") with no display attached yet. The faculty
      // reminders work for those; only the classroom screen cue waits until the room is registered.
      await addColumn(conn, 'timetable_entries', 'room_label', 'VARCHAR(80) NULL');
      await addColumn(conn, 'lectures', 'room_label', 'VARCHAR(80) NULL');
      await conn.query('ALTER TABLE `timetable_entries` MODIFY COLUMN `screen_id` VARCHAR(50) NULL');
      await conn.query('ALTER TABLE `lectures` MODIFY COLUMN `screen_id` VARCHAR(50) NULL');
      // Copy the display's own room text across so a slot keeps a readable classroom even if the
      // display is later renamed; typed rooms are already stored as-is.
      await conn.query(`UPDATE timetable_entries t
        JOIN screens s ON s.id = t.screen_id
        SET t.room_label = NULLIF(TRIM(COALESCE(NULLIF(t.room_label, ''), s.location, s.name, '')), '')
        WHERE t.room_label IS NULL`);
      await conn.query(`UPDATE lectures l
        JOIN screens s ON s.id = l.screen_id
        SET l.room_label = NULLIF(TRIM(COALESCE(NULLIF(l.room_label, ''), s.location, s.name, '')), '')
        WHERE l.room_label IS NULL`);
    },
  },
  {
    id: '013_role_faculty',
    async up(conn) {
      // Teachers are not signage operators. Until now a faculty account had to be created as some
      // admin role (the Smart Cast importer used Monitoring User), which is why a teacher signing in
      // was handed the signage console. A real Faculty role can only open the Faculty Portal.
      await conn.query(
        "ALTER TABLE `users` MODIFY `role` ENUM('Super Administrator','IT Administrator','Content Manager','Monitoring User','Faculty') NOT NULL DEFAULT 'Content Manager'"
      );
      // Accounts the Smart Cast importer made (Monitoring User whose menus are only Dashboard + Faculty
      // Portal) become real Faculty accounts with the portal alone. Chosen in code rather than one
      // UPDATE, because allowed_menus is free TEXT and must be parsed before it is trusted.
      const [rows] = await conn.query(
        "SELECT id, allowed_menus FROM users WHERE role = 'Monitoring User' AND allowed_menus IS NOT NULL AND allowed_menus <> ''"
      );
      for (const row of rows) {
        let menus;
        try {
          menus = JSON.parse(row.allowed_menus);
        } catch {
          continue;
        }
        if (!Array.isArray(menus)) continue;
        const only = menus.filter((m) => m === 'faculty' || m === 'dashboard');
        if (only.length !== menus.length || !only.includes('faculty')) continue;
        await conn.query("UPDATE users SET role = 'Faculty', allowed_menus = ? WHERE id = ?", [
          JSON.stringify(['faculty']),
          row.id,
        ]);
      }
    },
  },
  {
    id: '014_cast_classrooms',
    async up(conn) {
      /* The classrooms an admin plans lessons in, as the campus writes them on the door. Until now the
         only rooms to choose from were the registered displays, so a real classroom like "575" could
         only be typed fresh every single time. This is the list the admin builds by typing, plus what a
         timetable sheet brings in — deliberately NOT a copy of the display list. */
      await conn.query(`CREATE TABLE IF NOT EXISTS cast_classrooms (
        id VARCHAR(64) NOT NULL PRIMARY KEY,
        name VARCHAR(120) NOT NULL,
        room_key VARCHAR(120) NOT NULL,
        source VARCHAR(20) NOT NULL DEFAULT 'manual',
        screen_id VARCHAR(64) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        created_by VARCHAR(64) NULL,
        UNIQUE KEY uniq_cast_classroom_key (room_key),
        KEY cast_classroom_screen (screen_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    },
  },
  {
    id: '015_cast_classroom_collation',
    async up(conn) {
      /* 014 created the table with the server's default collation (utf8mb4_general_ci on most XAMPP
         installs) while every other table here is utf8mb4_unicode_ci. Comparing room_key with
         timetable_entries.room_label then fails with "Illegal mix of collations", which broke the
         classroom list the moment a room was matched against timetable slots. Convert the table. */
      await conn.query(`ALTER TABLE cast_classrooms CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    },
  },
  {
    id: '016_classroom_screen_group',
    async up(conn) {
      /* A classroom is an asset that can hold several displays: one projector and two TVs all carry the
         same classroom number, and a faculty cast to that number must reach every one of them. Until now
         cast_classrooms.screen_id held exactly one display. This join table keeps any number, and the old
         column stays in sync with the FIRST linked screen so every existing join (timetable's
         EFFECTIVE_SCREEN, the classroom lookups in the portal) keeps working untouched. */
      await conn.query(`CREATE TABLE IF NOT EXISTS cast_classroom_screens (
        classroom_id VARCHAR(64) NOT NULL,
        screen_id VARCHAR(64) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (classroom_id, screen_id),
        KEY ccs_screen (screen_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      // Every single link made before this migration becomes the first member of its classroom group.
      await conn.query(`INSERT IGNORE INTO cast_classroom_screens (classroom_id, screen_id)
        SELECT id, screen_id FROM cast_classrooms WHERE screen_id IS NOT NULL AND screen_id <> ''`);
    },
  },
  {
    id: '017_timetable_semester',
    async up(conn) {
      /* The college keeps one timetable sheet per department per semester, so several uploads have to
         coexist without mixing up. Department was already stored per row; semester only ever lived
         inside the free-text class label ("BBA SEM-1 - Div-A"), which cannot be filtered on. One
         column, canonical short text ("Semester 1"), blank when neither the sheet nor the admin said. */
      await addColumn(conn, 'timetable_entries', 'semester', "VARCHAR(40) NOT NULL DEFAULT '' AFTER department");
      await addIndex(conn, 'timetable_entries', 'idx_tt_dept_sem', '`department`, `semester`');
    },
  },
  {
    id: '018_casting_on_by_default',
    async up(conn) {
      /* A display exists in this product for one purpose: to be cast to. The column that says whether a
         screen may receive a cast defaulted to OFF, and the two ways a screen is created disagreed about
         it — pairing adoption writes casting_enabled = 1, while the admin's Screen Registration form
         writes nothing and so leaves the default 0. A classroom built with that form therefore answered
         "Casting is switched off for this display" forever, and the switch that would fix it is not in
         the form the IT desk used to create the display; it lives in Smart Cast → Devices.

         From here a display is castable the moment it is registered. The switch keeps its authority:
         only rows nobody has ever switched in Smart Cast are flipped, so a deliberate "off" stays off,
         and turning a display off still ends its live cast on the spot. */
      await conn.query('ALTER TABLE screens MODIFY COLUMN casting_enabled TINYINT(1) NOT NULL DEFAULT 1');
      await conn.query(
        `UPDATE screens s
            SET s.casting_enabled = 1
          WHERE s.is_active = 1
            AND s.casting_enabled = 0
            AND NOT EXISTS (
              SELECT 1 FROM cast_logs l
               WHERE l.screen_id = s.id AND l.action = 'casting-toggle'
            )`
      );
    },
  },
  {
    /* Which display in the room this one is. The room editor has always had three role cards (Projector,
       L-TV, R-TV) and the TV in front of the class shows only a campus-wide number, so nobody could tell
       the projector from the left television. The role was never stored: the cards drew a paper screen of
       their own (700-LTV), and a television that paired for real could not light one. From here the role
       lives on the display itself, so the pairing, the room editor and the screen on the wall all agree. */
    id: '019_screen_role',
    up: async (conn) => {
      await addColumn(conn, 'screens', 'role', "VARCHAR(16) NOT NULL DEFAULT '' AFTER device_type");
      /* What the old cards left behind: rows they named "<room> Projector" and the like are given the
         role they were always meant to carry, so a room that was set up by hand before this keeps its
         layout instead of going blank. A projector registered as a projector is the projector. */
      await conn.query(`UPDATE screens SET role = 'Projector' WHERE role = '' AND name LIKE '% Projector'`);
      await conn.query(`UPDATE screens SET role = 'L-TV' WHERE role = '' AND name LIKE '% L-TV'`);
      await conn.query(`UPDATE screens SET role = 'R-TV' WHERE role = '' AND name LIKE '% R-TV'`);
      await conn.query(`UPDATE screens SET role = 'Projector' WHERE role = '' AND device_type = 'Projector'`);
    },
  },
  {
    id: '020_notice_target_rooms',
    up: async (conn) => {
      // A notice may be aimed at particular classrooms instead of every TV.
      // JSON array of cast_classrooms ids; NULL or [] means "all classrooms".
      await addColumn(conn, 'tv_notices', 'target_rooms', 'TEXT NULL');
    },
  },
];

export async function runMigrations() {
  // Every migration below is an ALTER, so an empty database (a hosting panel creates one blank) has
  // to get the base tables first. Does nothing when the tables already exist.
  await ensureBaseSchema();
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id VARCHAR(100) NOT NULL PRIMARY KEY,
    applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  const [done] = await pool.query('SELECT id FROM schema_migrations');
  const applied = new Set(done.map((r) => r.id));

  for (const m of MIGRATIONS) {
    if (applied.has(m.id)) continue;
    const conn = await pool.getConnection();
    try {
      await m.up(conn);
      await conn.query('INSERT INTO schema_migrations (id) VALUES (?)', [m.id]);
      console.log(`🗄️  Applied migration ${m.id}`);
    } finally {
      conn.release();
    }
  }
}
