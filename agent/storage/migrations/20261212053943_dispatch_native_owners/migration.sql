ALTER TABLE `dispatch_records` ADD `request_key` text;--> statement-breakpoint
ALTER TABLE `dispatch_records` ADD `receipt_thread_id` text;--> statement-breakpoint
UPDATE dispatch_records
SET request_key = json_extract(data, '$.request.key'),
    data = json_remove(data, '$.request.key')
WHERE json_type(data, '$.request.key') = 'text';
--> statement-breakpoint
UPDATE dispatch_records
SET receipt_thread_id = json_extract(data, '$.receiptThreadId'),
    data = json_remove(data, '$.receiptThreadId')
WHERE json_type(data, '$.receiptThreadId') = 'text';
--> statement-breakpoint
CREATE INDEX `dispatch_records_request` ON `dispatch_records` (`scope`,`request_key`);--> statement-breakpoint
CREATE INDEX `dispatch_records_receipt` ON `dispatch_records` (`scope`,`receipt_thread_id`);