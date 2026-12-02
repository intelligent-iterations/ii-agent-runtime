"""Collect candidate bytes only. Nothing returned by the renderer is trusted.

A known problem prints {"error": code, ...} and exits 0, so the coordinator can name
the fix; it maps known codes to its own messages and never shows this output."""
import json,os,stat,sys,tarfile
from pathlib import Path
max_video_bytes=int(sys.argv[1]);expected_video_count=int(sys.argv[2]);video_directory=Path('/workspace/repository/out')
def fail(code,**extra):
 print(json.dumps({'error':code,**extra}));sys.exit(0)
if video_directory.is_symlink() or not video_directory.is_dir():fail('no-out')
total_video_bytes=0;video_count=0
with tarfile.open('/workspace/candidates.tar','w',format=tarfile.USTAR_FORMAT) as archive:
 for video_path in video_directory.iterdir():
  if video_path.suffix!='.mp4':continue
  video_count+=1
  if video_count>expected_video_count:fail('too-many')
  try:video_descriptor=os.open(video_path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
  except OSError:fail('not-regular')
  with os.fdopen(video_descriptor,'rb') as video_stream:
   file_info=os.fstat(video_descriptor)
   if not stat.S_ISREG(file_info.st_mode) or file_info.st_nlink!=1:fail('not-regular')
   total_video_bytes+=file_info.st_size
   if total_video_bytes>max_video_bytes:fail('too-large')
   entry=tarfile.TarInfo(video_path.name);entry.size=file_info.st_size;entry.mode=0o600;archive.addfile(entry,video_stream)
if video_count!=expected_video_count:fail('too-few',found=video_count)
print(json.dumps({'ok':True}))
