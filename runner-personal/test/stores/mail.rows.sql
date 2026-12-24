-- Made up. {DAY} is replaced with the start of today in Unix seconds. In "flags", 1 is read and 2 is deleted.
-- Unread in an inbox: 1, 3, 6. In an inbox and received today: 1, 2, 4, 6.
INSERT INTO mailboxes (ROWID, url) VALUES (101, 'imap://ONE/INBOX'), (102, 'imap://ONE/Archive'), (103, 'imap://TWO/%5BGmail%5D/All%20Mail'), (104, 'imap://TWO/INBOX'), (105, 'ews://THREE/Inbox');
INSERT INTO addresses (ROWID, address, comment) VALUES (101, 'anna@example.com', 'Anna Example'), (102, 'shop@example.com', '');
INSERT INTO subjects (ROWID, subject) VALUES (101, 'Lunch plans'), (102, 'Your order');
INSERT INTO messages (ROWID, global_message_id, sender, subject_prefix, subject, mailbox, flags, date_received) VALUES
  (101, 101, 101, 'Re: ', 101, 101, 0, {DAY} + 60),
  (102, 102, 102, NULL,   102, 101, 1, {DAY} + 120),
  (103, 103, 102, NULL,   102, 101, 0, {DAY} - 3600),
  (104, 104, 101, NULL,   101, 105, 1, {DAY} + 180),
  (105, 105, 101, NULL,   101, 102, 0, {DAY} + 240), -- in the archive
  (106, 106, 102, NULL,   102, 103, 0, {DAY} + 300), -- Gmail: stored in All Mail, shown in the inbox by its label
  (107, 107, 101, NULL,   101, 103, 0, {DAY} + 360), -- Gmail, archived
  (108, 108, 101, NULL,   101, 101, 2, {DAY} + 420); -- deleted, unread
INSERT INTO labels (message_id, mailbox_id) VALUES (106, 104);
