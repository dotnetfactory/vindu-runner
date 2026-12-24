-- Made up. {DAY} is replaced with the start of today in Unix seconds. Dates are seconds since 2001.
-- Pages opened today: 1, 3, 4.
INSERT INTO history_items (id, url, visit_count, daily_visit_counts, should_recompute_derived_visit_counts, visit_count_score) VALUES
  (101, 'https://news.example/today?session=made-up#top', 3, X'', 0, 0),
  (102, 'https://short.example/a', 1, X'', 0, 0),
  (103, 'https://long.example/page', 1, X'', 0, 0),
  (104, 'https://broken.example/', 1, X'', 0, 0);
INSERT INTO history_visits (id, history_item, visit_time, title, load_successful, redirect_destination) VALUES
  (101, 101, {DAY} + 60 - 978307200, 'News today', 1, NULL),
  (102, 102, {DAY} + 120 - 978307200, NULL, 1, 103), -- sent on to the next one at once
  (103, 103, {DAY} + 121 - 978307200, 'The long page', 1, NULL),
  (104, 101, {DAY} + 180 - 978307200, 'News today', 1, NULL),
  (105, 104, {DAY} + 240 - 978307200, NULL, 0, NULL), -- did not load
  (106, 101, {DAY} - 3600 - 978307200, 'News today', 1, NULL);
INSERT INTO history_visits (id, history_item, visit_time, title, origin, synthesized) VALUES
  (107, 103, {DAY} + 300 - 978307200, 'On the phone', 1, 0), -- brought by iCloud from another device
  (108, 103, {DAY} + 360 - 978307200, 'Nobody opened it', 0, 1); -- added by Safari itself
