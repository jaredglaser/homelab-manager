-- Rows written before this version name the highest tag of any kind, such as a pre-release or a date.
-- The stack page now shows this value, so it stays empty until the next check of the image.
UPDATE image_update_checks SET latest_overall_tag = NULL WHERE latest_overall_tag IS NOT NULL;
