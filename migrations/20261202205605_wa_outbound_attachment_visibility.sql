-- Inbox users may read an outbound attachment only when they can read its
-- message. Keep the existing policy for inbound files. The service role still
-- uploads and signs files for WhatsApp before the message exists.
create policy wa_outbound_attachment_message_read
  on storage.objects as restrictive for select to authenticated
  using (
    bucket_id <> 'wa-media'
    or name not like 'outbound/%'
    or exists (
      select 1
      from public.wa_messages as message
      where message.media_path = objects.name
        and message.direction = 'out'
        and message.purpose <> 'payslip'
    )
  );

create index if not exists wa_messages_outbound_media_path_idx
  on public.wa_messages (media_path)
  where direction = 'out' and media_path is not null;
