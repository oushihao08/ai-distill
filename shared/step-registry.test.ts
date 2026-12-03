/** 验证各材料后端和工作流类型适用的稳定步骤集合，不重编号持久化 ordinal。 */
import {expect,test} from 'bun:test';
import {STEP_REGISTRY,getWorkflowStepDefinitions} from './step-registry';

test('STEP_REGISTRY 仅保留入库、提取、脱敏、旧规则身份、出题与交付归档，不重编号持久化 ordinal',()=>{
  expect(STEP_REGISTRY.map(step=>step.ordinal)).toEqual([1,2,9,3,4,8]);
  expect(getWorkflowStepDefinitions('legacy').map(step=>step.ordinal)).toEqual([1,9,4,8]);
});

test('library_v1 题目从出题直接衔接交付归档',()=>{
  expect(getWorkflowStepDefinitions('library_v1').map(step=>step.ordinal)).toEqual([4,8]);
});

test('legacy 材料包保留入库与脱敏步骤',()=>{
  expect(getWorkflowStepDefinitions('legacy','material_package').map(step=>step.ordinal)).toEqual([1,9]);
});
