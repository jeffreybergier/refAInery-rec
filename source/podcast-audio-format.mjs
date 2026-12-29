import { demand } from './document-wire.mjs';

// @relation(RF-SW-REC-POD-003, scope=range_start, role=Implementation)
const aliases={
  mpeg:['audio/mpeg','audio/mp3','audio/x-mp3','audio/mpeg3','audio/x-mpeg'],
  mp4:['audio/mp4','audio/m4a','audio/x-m4a','audio/mp4a-latm'],
  ogg:['audio/ogg','application/ogg','audio/opus','audio/vorbis','audio/x-ogg'],
  aac:['audio/aac','audio/x-aac','audio/aacp'],
  wav:['audio/wav','audio/wave','audio/x-wav','audio/vnd.wave'],
  flac:['audio/flac','audio/x-flac'],
  webm:['audio/webm'],
};
export const audioMime=kind=>Object.hasOwn(aliases,kind) ? aliases[kind][0] : '';
export function audioKind(mime) {
  const type=typeof mime==='string' && mime.split(';',1)[0].trim().toLowerCase();
  return Object.keys(aliases).find(kind=>aliases[kind].includes(type));
}
const valid=condition=>demand(condition,404);
const tag=(buffer,offset=0,length=4)=>buffer.toString('latin1',offset,offset+length);

async function wave(read,size) {
  const header=await read(0,12);
  valid(tag(header)==='RIFF' && tag(header,8)==='WAVE' && header.readUInt32LE(4)===size-8);
  let at=12,align=0,data=false;
  while (at<size) {
    const chunk=await read(at,8), name=tag(chunk), length=chunk.readUInt32LE(4);
    at+=8;
    valid(at+length+(length%2)<=size);
    if (name==='fmt ') {
      valid(!align && length>=16);
      const fmt=await read(at,16), channels=fmt.readUInt16LE(2), rate=fmt.readUInt32LE(4), bits=fmt.readUInt16LE(14);
      const codec=fmt.readUInt16LE(0);
      align=fmt.readUInt16LE(12);
      valid((codec===1 && [8,16,24,32].includes(bits) || codec===3 && [32,64].includes(bits)) &&
        channels>0 && rate>0 && align===channels*bits/8 && fmt.readUInt32LE(8)===rate*align);
    }
    if (name==='data') {
      valid(align && !data && length>0 && length%align===0);
      data=true;
    }
    at+=length+(length%2);
  }
  valid(data);
}

async function mp4(read,size) {
  async function scan(start,end,visit) {
    for(let at=start;at<end;) {
      valid(end-at>=8);
      const box=await read(at,8), type=tag(box,4);
      let length=box.readUInt32BE(0), header=8;
      if (length===1) {
        valid(end-at>=16);
        length=Number((await read(at+8,8)).readBigUInt64BE()); header=16;
      } else if (length===0) length=end-at;
      valid(length>=header && length<=end-at);
      await visit(type,at+header,at+length);
      at+=length;
    }
  }
  let ftyp=false,mdat=false,sound=false;
  await scan(0,size,async(type,start,end)=>{
    if (type==='ftyp') { valid(start===8 && end-start>=8); ftyp=true; }
    if (type==='mdat') mdat||=end>start;
    if (type!=='moov') return;
    await scan(start,end,async(type,start,end)=>{
      if (type!=='trak') return;
      await scan(start,end,async(type,start,end)=>{
        if (type!=='mdia') return;
        await scan(start,end,async(type,start,end)=>{
          if (type!=='hdlr') return;
          valid(end-start>=24);
          const handler=tag(await read(start+8,4));
          valid(handler!=='vide'); sound||=handler==='soun';
        });
      });
    });
  });
  valid(ftyp && mdat && sound);
}

const mpeg1=[0,32,40,48,56,64,80,96,112,128,160,192,224,256,320];
const mpeg2=[0,8,16,24,32,40,48,56,64,80,96,112,128,144,160];
function mp3Length(h) {
  const v=(h[1]>>3)&3, layer=(h[1]>>1)&3, rate=[44100,48000,32000][(h[2]>>2)&3];
  const bitrate=(v===3?mpeg1:mpeg2)[h[2]>>4];
  valid(h[0]===255 && (h[1]&224)===224 && v!==1 && layer===1 && rate && bitrate);
  return Math.floor((v===3?144000:72000)*bitrate/(rate/(v===0?4:v===2?2:1)))+((h[2]>>1)&1);
}
function adtsLength(h) {
  const length=((h[3]&3)<<11)|(h[4]<<3)|(h[5]>>5);
  valid(h[0]===255 && (h[1]&246)===240 && ((h[2]>>2)&15)<13 && length>((h[1]&1)?7:9));
  return length;
}
async function frames(read,size,kind) {
  let at=0, count=0;
  if (size>=10) {
    const head=await read(0,10);
    if (tag(head,0,3)==='ID3') {
      valid([2,3,4].includes(head[3]) && head.subarray(6).every(b=>b<128));
      at=10+head.subarray(6).reduce((n,b)=>(n<<7)+b,0)+(head[3]===4 && (head[5]&16)?10:0);
    }
  }
  if (kind==='mpeg' && size-at>=128 && tag(await read(size-128,3),0,3)==='TAG') size-=128;
  const header=kind==='mpeg'?4:7, length=kind==='mpeg'?mp3Length:adtsLength;
  while (at<size) {
    valid(size-at>=header);
    at+=length(await read(at,header)); count++;
  }
  valid(count && at===size);
}

const oggCrc=Uint32Array.from({length:256},(_,n)=>{
  let r=n<<24;
  for(let i=0;i<8;i++) r=(r<<1)^((r>>>31)?0x04c11db7:0);
  return r;
});
async function ogg(read,size) {
  let at=0,sequence=0,serial,ended=true,continued=false,packets=0;
  while(at<size) {
    const head=await read(at,27), flags=head[5], segments=head[26];
    valid(tag(head)==='OggS' && head[4]===0 && !(flags&~7) && segments>0);
    const lacing=await read(at+27,segments), length=27+segments+lacing.reduce((n,b)=>n+b,0);
    const page=await read(at,length), stream=head.readUInt32LE(14), seq=head.readUInt32LE(18);
    if (ended) {
      const first=page.subarray(27+segments), codec=tag(first,0,8);
      valid((flags&2) && !seq && (codec==='OpusHead' || tag(first,0,7)==='\x01vorbis' ||
        tag(first,0,5)==='\x7fFLAC' || codec==='Speex   '));
      sequence=0; serial=stream; packets=0;
    } else valid(!(flags&2));
    valid(stream===serial && seq===sequence++ && Boolean(flags&1)===continued);
    let crc=0;
    for(let i=0;i<page.length;i++) crc=(crc<<8)^oggCrc[(crc>>>24)^(i>=22 && i<26?0:page[i])];
    valid((crc>>>0)===head.readUInt32LE(22));
    packets+=lacing.filter(n=>n!==255).length;
    continued=lacing.at(-1)===255; ended=Boolean(flags&4);
    if (ended) valid(!continued && packets>=2);
    at+=length;
  }
  valid(at>0 && ended);
}

async function flac(read,size) {
  valid(tag(await read(0,4))==='fLaC');
  let at=4,last=false;
  while(!last) {
    const head=await read(at,4), type=head[0]&127, length=head.readUIntBE(1,3);
    valid(type<127 && (at===4 ? type===0 && length===34 : type!==0));
    if (at===4) {
      const info=await read(at+4,34);
      valid(info.readUInt16BE(0)>=16 && info.readUInt16BE(2)>=info.readUInt16BE(0) && info.readUIntBE(10,3)>>4);
    }
    at+=4+length; last=Boolean(head[0]&128);
  }
  const sync=await read(at,6);
  valid(sync[0]===255 && (sync[1]&254)===248 && (sync[2]>>4)>0 && (sync[2]&15)<15 && !(sync[3]&1));
}

async function webm(read,size) {
  async function vint(at,end,id=false) {
    valid(at<end);
    const [first]=await read(at,1);
    valid(first);
    const width=Math.clz32(first)-23;
    valid(width<=(id?4:8) && at+width<=end);
    const bytes=await read(at,width), mask=(128>>(width-1))-1;
    let value=id?first:first&mask, unknown=!id && value===mask;
    for (let i=1;i<width;i++) { value=value*256+bytes[i]; unknown&&=bytes[i]===255; }
    return {value,width,unknown};
  }
  async function scan(at,end,visit,segment=false) {
    while(at<end) {
      const type=await vint(at,end,true);
      at+=type.width;
      const length=await vint(at,end);
      at+=length.width;
      valid(length.unknown ? segment && type.value===0x18538067 : length.value<=end-at);
      const next=length.unknown ? end : at+length.value;
      await visit(type.value,at,next);
      at=next;
    }
  }
  async function integer(start,end) {
    valid(end>start && end-start<=6);
    return (await read(start,end-start)).readUIntBE(0,end-start);
  }
  const tracks=new Set();
  let header=false,block=false;
  async function blockAt(start,end) {
    const number=await vint(start,end);
    valid(!number.unknown && end-start>number.width+3);
    block||=tracks.has(number.value);
  }
  await scan(0,size,async(type,start,end)=>{
    if (type===0x1a45dfa3) await scan(start,end,async(type,start,end)=>{
      if (type===0x4282) header=end-start===4 && tag(await read(start,4))==='webm';
    });
    if (type!==0x18538067) return;
    valid(header);
    await scan(start,end,async(type,start,end)=>{
      if (type===0x1654ae6b) await scan(start,end,async(type,start,end)=>{
        if (type!==0xae) return;
        let number, media, codec;
        await scan(start,end,async(type,start,end)=>{
          if (type===0xd7) number=await integer(start,end);
          if (type===0x83) media=await integer(start,end);
          if (type===0x86 && end-start<=8) codec=tag(await read(start,end-start),0,end-start);
        });
        valid(media!==1 && tracks.size<32 && !tracks.has(number));
        if (media===2 && ['A_OPUS','A_VORBIS'].includes(codec) && number>0) tracks.add(number);
      });
      if (type===0x1f43b675) await scan(start,end,async(type,start,end)=>{
        if (type===0xa3) await blockAt(start,end);
        if (type===0xa0) await scan(start,end,async(type,start,end)=>{
          if (type===0xa1) await blockAt(start,end);
        });
      });
    });
  },true);
  valid(block);
}

export async function validateAudio(file,size,kind,signal) {
  // Seek over payload when the container supplies lengths. Use a bounded
  // read-ahead window for repeated frame/page headers; never buffer an episode.
  let start=-1, window=Buffer.alloc(0);
  async function read(at,length) {
    signal.throwIfAborted();
    valid(at>=0 && at+length<=size);
    if (at<start || at+length>start+window.length) {
      const next=Buffer.allocUnsafe(Math.min(size-at,65536));
      for(let got=0;got<next.length;) {
        const {bytesRead}=await file.read(next,got,next.length-got,at+got);
        if (!bytesRead) demand(false,503);
        got+=bytesRead;
      }
      window=next; start=at;
    }
    return window.subarray(at-start,at-start+length);
  }
  switch(kind) {
    case 'wav': return wave(read,size);
    case 'mp4': return mp4(read,size);
    case 'mpeg': case 'aac': return frames(read,size,kind);
    case 'ogg': return ogg(read,size);
    case 'flac': return flac(read,size);
    case 'webm': return webm(read,size);
    default: valid(false);
  }
}
// @relation(RF-SW-REC-POD-003, scope=range_end)
