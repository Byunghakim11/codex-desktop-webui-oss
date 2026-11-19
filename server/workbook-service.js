import path from 'node:path';
import { fileVersion } from './download-snapshots.js';
import { fileError } from './file-preview-policy.js';
import { WorkbookRunner } from './workbook-runner.js';

const check=signal=>{if(signal?.aborted)throw fileError(499,'ABORTED');};
export class WorkbookService {
  constructor({files,runner,parse}={}) {
    this.files=files;this.runner=runner??(parse?null:new WorkbookRunner());
    this.parse=parse??((bytes,request,signal,reservation)=>this.runner.parse(bytes,request,signal,reservation));
  }
  async read(scope,query,signal) {
    check(signal);
    const opened=await this.files.open(scope,query,'file',signal);
    let reservation;
    try {
      check(signal);
      const size=Number(opened.stat.size),version=fileVersion(opened.stat);
      if(!/\.xlsx$/i.test(opened.relative))throw fileError(415,'WORKBOOK_UNSUPPORTED');
      if(size>25*1048576)throw fileError(413,'WORKBOOK_LIMIT');
      if(query.version!=null&&query.version!==version)throw fileError(409,'FILE_CHANGED');
      reservation=this.runner?.acquireBytes(size);
      const buffer=Buffer.alloc(size);let offset=0;
      while(offset<size) {
        check(signal);const {bytesRead}=await opened.handle.read(buffer,offset,Math.min(65536,size-offset),offset);
        if(!bytesRead)throw fileError(409,'FILE_CHANGED');offset+=bytesRead;
      }
      check(signal);
      const request={};for(const key of ['sheet','rowStart','columnStart','rowCount','columnCount'])if(query[key]!=null)request[key]=query[key];
      const value=await this.parse(buffer,request,signal,reservation);check(signal);
      const current=await opened.handle.stat({bigint:true});check(signal);
      if(!opened.lease.alive||fileVersion(current)!==version)throw fileError(409,'FILE_CHANGED');
      const context=await this.files.context(scope,{...query,rootRevision:opened.context.rootRevision},signal);check(signal);
      if(context.rootRevision!==opened.context.rootRevision)throw fileError(409,'PROJECT_CHANGED');
      return {...value,context:this.files.publicContext(opened.context),path:opened.relative,name:path.basename(opened.relative),size,version,downloadAllowed:true};
    }finally{try{reservation?.release();}finally{await opened.close();}}
  }
  dispose(){this.runner?.dispose();}
}
