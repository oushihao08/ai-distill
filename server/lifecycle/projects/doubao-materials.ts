/** 豆包材料DOCX布局注册：现行豆包高经济价值与返修按冻结原附件分卷输出，仅历史旧名豆包高经保留合册兼容。 */
import {DOUBAO_LEGAL_PROJECT_KEYS} from './doubao';
import type {SyncProjectImplementations} from '../project-registry';
import type {ProjectIdentity} from '../step-types';
import type {MaterialDocxLayout} from '../material-docx';
export function registerDoubaoMaterialLayouts(registry:SyncProjectImplementations<ProjectIdentity,MaterialDocxLayout>){
 for(const key of DOUBAO_LEGAL_PROJECT_KEYS)registry.register(key,()=>'source');
 registry.register('豆包高经',()=>'combined');
}
