"""Validate MP4-only inputs in a fresh worker that never executes project code.

A video that fails a check prints {"error": code, "file": name, ...} and exits 0, so
the coordinator can say which check failed and how to fix it."""
import hashlib,json,os,stat,subprocess,sys
from pathlib import Path
max_video_bytes=int(sys.argv[1]);expected_video_count=int(sys.argv[2]);video_directory=Path('/workspace/repository/out')
def fail(code,**extra):
 print(json.dumps({'error':code,**extra}));sys.exit(0)
if video_directory.is_symlink() or not video_directory.is_dir():fail('no-out')
files=sorted(video_directory.glob('*.mp4'))
if len(files)!=expected_video_count:fail('count')
records=[];open_video_streams=[];total_video_bytes=0
try:
 for video_path in files:
  video_descriptor=os.open(video_path,os.O_RDONLY|os.O_NOFOLLOW);video_stream=os.fdopen(video_descriptor,'rb');open_video_streams.append(video_stream);file_info=os.fstat(video_descriptor)
  if not stat.S_ISREG(file_info.st_mode) or file_info.st_nlink!=1:fail('not-regular',file=video_path.name)
  total_video_bytes+=file_info.st_size
  if total_video_bytes>max_video_bytes:fail('too-large')
  try:
   probe_result=subprocess.run(['ffprobe','-v','error','-show_streams','-show_format','-of','json',str(video_path)],capture_output=True,text=True,timeout=30,check=True)
   probe=json.loads(probe_result.stdout);duration=float(probe['format']['duration'])
  except Exception:fail('unreadable',file=video_path.name)
  video_stream_info=next((stream for stream in probe['streams'] if stream.get('codec_type')=='video'),None)
  if video_stream_info is None:fail('no-video',file=video_path.name)
  if not video_stream_info['height']>video_stream_info['width']:fail('landscape',file=video_path.name,width=video_stream_info['width'],height=video_stream_info['height'])
  if not any(stream.get('codec_type')=='audio' for stream in probe['streams']):fail('no-audio',file=video_path.name)
  if not 0<duration<=180:fail('duration',file=video_path.name,seconds=round(duration,2))
  if subprocess.run(['ffmpeg','-v','error','-threads','1','-i',str(video_path),'-f','null','-'],capture_output=True,timeout=120).returncode!=0:fail('decode',file=video_path.name)
  video_sha256=hashlib.file_digest(video_stream,'sha256').hexdigest();video_stream.seek(0)
  records.append({'file':video_path.name,'bytes':file_info.st_size,'sha256':video_sha256,'width':video_stream_info['width'],'height':video_stream_info['height'],'duration_s':duration,'audio':True,'full_decode':'passed'})
 print(json.dumps({'videos':records}))
finally:
 for video_stream in open_video_streams:video_stream.close()
