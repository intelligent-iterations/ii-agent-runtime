"""Trusted coordinator: accept bounded regular MP4 members and rebuild the tar.

Never execute or extract archive paths/metadata. Media decoding runs elsewhere.
"""
import hashlib,json,os,re,sys,tarfile
from pathlib import Path
source_archive,staging_directory,rebuilt_archive=map(Path,sys.argv[1:4]);max_video_bytes,expected_video_count=map(int,sys.argv[4:6])
if source_archive.stat().st_size>max_video_bytes+1048576:raise ValueError('Archive exceeds export limit')
staging_directory.mkdir(mode=0o700);video_directory=staging_directory/'out';video_directory.mkdir(mode=0o700)
records=[];seen_names=set();total_video_bytes=0
with tarfile.open(source_archive,'r|') as archive:
 for member in archive:
  name=member.name
  if (len(records)>=expected_video_count or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._ -]{0,94}\.mp4',name)
      or member.type!=tarfile.REGTYPE or member.linkname or member.sparse is not None
      or member.pax_headers or name.casefold() in seen_names):raise ValueError('Unsafe or unexpected archive member')
  total_video_bytes+=member.size
  if member.size<1 or total_video_bytes>max_video_bytes:raise ValueError('Videos exceed export limit')
  seen_names.add(name.casefold());video_hasher=hashlib.sha256();remaining_bytes=member.size
  with archive.extractfile(member) as video_stream, (video_directory/name).open('xb') as staged_video:
   os.chmod(video_directory/name,0o600)
   while remaining_bytes:
    chunk=video_stream.read(min(65536,remaining_bytes))
    if not chunk:raise ValueError('Truncated archive member')
    staged_video.write(chunk);video_hasher.update(chunk);remaining_bytes-=len(chunk)
  records.append({'file':name,'bytes':member.size,'sha256':video_hasher.hexdigest()})
if len(records)!=expected_video_count:raise ValueError('Incorrect video count')
with rebuilt_archive.open('xb') as stream:
 os.chmod(rebuilt_archive,0o600)
 with tarfile.open(fileobj=stream,mode='w',format=tarfile.USTAR_FORMAT) as archive:
  for record in sorted(records,key=lambda video_record:video_record['file']):
   entry=tarfile.TarInfo(record['file']);entry.size=record['bytes'];entry.mode=0o600
   with (video_directory/record['file']).open('rb') as video_stream:archive.addfile(entry,video_stream)
print(json.dumps({'videos':records,'archive_bytes':rebuilt_archive.stat().st_size}))
