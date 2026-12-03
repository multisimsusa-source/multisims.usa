-- 3 Dec (Zafir): the carrier's file for a line can be any file of any size. The bucket had its
-- own 25 MB cap and PDF/image types only. Both are lifted here: the only size cap left is the
-- project's global file size limit (Supabase Storage settings; 50 MB on the Free plan and not
-- raisable, up to 500 GB on Pro). Files are only ever served as a download (Content-Disposition:
-- attachment, signed links), so any type is safe to keep; staff upload them, never the public.

update storage.buckets
   set file_size_limit = null,
       allowed_mime_types = null,
       public = false
 where id = 'delivery-files';
