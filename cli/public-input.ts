/**
 * 只解包交付端输出的公开题面与案卷，独占创建新目录，保留清单供本地对账。
 * 不读取标答、调用模型或向外部平台发送文件。
 */
import {mkdir,rm,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {listZipEntries} from '../server/materials/raw-package-inspector';
import {CliError} from './client';
import {sha256Hex} from './shared';

export async function savePublicInput(zip:Uint8Array,outDir:string){
  const entries=listZipEntries(Buffer.from(zip),512*1024*1024);
  if(!entries.has('题面.txt')||entries.size<2)throw new CliError('交付输入不完整');
  const target=resolve(outDir);
  await mkdir(target,{mode:0o700});
  try{
    await mkdir(join(target,'案卷'),{mode:0o700});
    const files=[];
    for(const [path,read] of entries){
      if(path!=='题面.txt'&&!/^案卷\/[^/\\:\x00-\x1f]+\.(pdf|docx)$/.test(path))throw new CliError('公开包含未授权路径');
      const bytes=read();
      if(!bytes.length)throw new CliError('公开包内文件为空');
      await writeFile(join(target,path),bytes,{flag:'wx',mode:0o600});
      files.push({path,size:bytes.length,sha256:sha256Hex(bytes)});
    }
    return {exported_directory:target,files};
  }catch(error){
    await rm(target,{recursive:true,force:true});
    throw error;
  }
}
