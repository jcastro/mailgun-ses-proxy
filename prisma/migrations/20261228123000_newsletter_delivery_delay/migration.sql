-- Only reclassify explicit SES delays. Keep raw events, SNS IDs and timestamps intact.
-- Guard both JSON layers: raw SES and SNS-wrapped payloads coexist with legacy text.
UPDATE NewsletterNotifications
SET type = 'delayed'
WHERE type = 'failed'
  AND messageId NOT LIKE 'proxy-suppressed-%'
  AND CASE WHEN JSON_VALID(rawEvent) THEN
    CASE WHEN JSON_UNQUOTE(JSON_EXTRACT(rawEvent, '$.Type')) = 'Notification' THEN
      CASE WHEN JSON_VALID(JSON_UNQUOTE(JSON_EXTRACT(rawEvent, '$.Message'))) THEN
        JSON_UNQUOTE(JSON_EXTRACT(JSON_UNQUOTE(JSON_EXTRACT(rawEvent, '$.Message')), '$.eventType'))
      END
    ELSE JSON_UNQUOTE(JSON_EXTRACT(rawEvent, '$.eventType')) END
  END = 'DeliveryDelay';
