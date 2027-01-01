-- Rows written before this version name the highest tag of any kind, such as a pre-release or a date, and the stack
-- page now shows this value. An old checked_at makes the web server check every image as soon as someone opens the app.
-- Otherwise the page would say for up to 12 hours that newer versions could not be checked.
UPDATE image_update_checks SET latest_overall_tag = NULL, checked_at = 'epoch';
