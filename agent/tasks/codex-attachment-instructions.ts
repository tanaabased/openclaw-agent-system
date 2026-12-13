export const codexAttachmentInstructions =
  'Use native create_attachment with attachment_type "pull_request" and this URL, then list_attachments. ' +
  'Use attach_artifact followed by list_artifacts only when the current pair is unavailable and the legacy pair is available. ' +
  'Honor native denials and check the inventory before retrying an uncertain attachment.';
