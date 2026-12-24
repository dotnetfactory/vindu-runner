-- Made up. {DAY} is replaced with the start of today in Unix seconds. Dates are seconds since 2001.
-- Minutes today: Safari 6 (one of them from a stretch that began before midnight) and com.example.notes 3.
INSERT INTO ZSOURCE (Z_PK, ZDEVICEID) VALUES (101, NULL), (102, 'made-up-phone');
INSERT INTO ZOBJECT (Z_PK, ZSTREAMNAME, ZVALUESTRING, ZSOURCE, ZSTARTDATE, ZENDDATE) VALUES
  (10101, '/app/usage', 'com.apple.Safari', NULL, {DAY} - 600 - 978307200, {DAY} + 60 - 978307200),
  (10102, '/app/usage', 'com.example.notes', 101, {DAY} + 60 - 978307200, {DAY} + 240 - 978307200),
  (10103, '/app/usage', 'com.apple.Safari', NULL, {DAY} + 240 - 978307200, {DAY} + 540 - 978307200),
  (10104, '/app/usage', 'com.example.phone', 102, {DAY} + 60 - 978307200, {DAY} + 540 - 978307200), -- another device
  (10105, '/app/usage', 'com.example.old', NULL, {DAY} - 7200 - 978307200, {DAY} - 3600 - 978307200),
  (10106, '/notification/usage', 'com.example.notes', NULL, {DAY} + 60 - 978307200, {DAY} + 540 - 978307200);
