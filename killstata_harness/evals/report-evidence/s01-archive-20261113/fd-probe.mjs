import { openSync, closeSync, fstatSync, createReadStream } from 'node:fs';
const fd=openSync(process.argv[2],'r');
try { for await (const chunk of createReadStream('',{fd,autoClose:false,start:0,highWaterMark:16})) { throw new Error('intended-limit'); } } catch(e) { console.log('stream-error',e.message); }
try { console.log('fd-still-open',fstatSync(fd).size); closeSync(fd); } catch(e) { console.log('fd-state',e.code); }
