-- Made up. {DAY} is replaced with the start of today in Unix seconds. Dates are nanoseconds since 2001.
-- Unread: 1, 3. Received today: 1, 2. Sent today: 7.
INSERT INTO handle (ROWID, id, service) VALUES (101, '+15550100001', 'iMessage'), (102, 'anna@example.com', 'iMessage');
INSERT INTO message (ROWID, guid, handle_id, text, attributedBody, is_from_me, is_read, is_finished, is_sent, date) VALUES
  (101, 'made-up-1', 101, 'Lunch at noon?', NULL, 0, 0, 1, 0, ({DAY} + 60 - 978307200) * 1000000000),
  (102, 'made-up-2', 102, NULL, X'040B73747265616D747970656481E803840140848484124E5341747472696275746564537472696E67008484084E534F626A656374008592848484084E53537472696E67019484012B0D53656520796F752074686572658684026949010D928484840C4E5344696374696F6E6172790094840169008686', 0, 1, 1, 0, ({DAY} + 120 - 978307200) * 1000000000),
  (103, 'made-up-3', 101, 'From yesterday', NULL, 0, 0, 1, 0, ({DAY} - 3600 - 978307200) * 1000000000),
  (107, 'made-up-7', 101, 'Yes', NULL, 1, 0, 1, 1, ({DAY} + 180 - 978307200) * 1000000000);
-- None of these is a message to count: a reaction from each side, a name change of a group, a system note, spam,
-- one that is still arriving, one that failed, one planned for tomorrow, one deleted.
INSERT INTO message (ROWID, guid, handle_id, text, is_from_me, is_finished, is_sent, date, associated_message_type, item_type, is_system_message, is_spam, error, schedule_type) VALUES
  (111, 'made-up-11', 101, 'Loved "Yes"', 0, 1, 0, ({DAY} + 200 - 978307200) * 1000000000, 2000, 0, 0, 0, 0, 0),
  (112, 'made-up-12', 101, 'Liked "Lunch"', 1, 1, 1, ({DAY} + 210 - 978307200) * 1000000000, 2001, 0, 0, 0, 0, 0),
  (113, 'made-up-13', 101, NULL, 0, 1, 0, ({DAY} + 220 - 978307200) * 1000000000, 0, 2, 0, 0, 0, 0),
  (114, 'made-up-14', 101, NULL, 0, 1, 0, ({DAY} + 230 - 978307200) * 1000000000, 0, 0, 1, 0, 0, 0),
  (115, 'made-up-15', 101, 'You won', 0, 1, 0, ({DAY} + 240 - 978307200) * 1000000000, 0, 0, 0, 1, 0, 0),
  (116, 'made-up-16', 101, NULL, 0, 0, 0, ({DAY} + 250 - 978307200) * 1000000000, 0, 0, 0, 0, 0, 0),
  (117, 'made-up-17', 101, 'Not sent', 1, 1, 0, ({DAY} + 260 - 978307200) * 1000000000, 0, 0, 0, 0, 22, 0),
  (118, 'made-up-18', 101, 'Tomorrow', 1, 0, 0, ({DAY} + 90000 - 978307200) * 1000000000, 0, 0, 0, 0, 0, 2),
  (119, 'made-up-19', 101, 'Deleted', 0, 1, 0, ({DAY} + 270 - 978307200) * 1000000000, 0, 0, 0, 0, 0, 0);
INSERT INTO chat (ROWID, guid, chat_identifier) VALUES (101, 'iMessage;-;+15550100001', '+15550100001');
INSERT INTO chat_message_join (chat_id, message_id) SELECT 101, ROWID FROM message WHERE ROWID BETWEEN 101 AND 118;
INSERT INTO chat_recoverable_message_join (chat_id, message_id, delete_date) VALUES (101, 119, 1);
