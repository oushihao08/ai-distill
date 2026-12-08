# GPT五题作答与独立评分实测报告

五题均已完成作答和独立评分。按每题百分制等权计算，**均分58.24，中位数60，范围33.33—80**。五题均未触发整体失效归零。

## 本轮范围

编号沿用原第九期创建时间升序名单，选取最早16题中的第2—6题，使用返修第九期本轮新题面、同版冻结rubric及公开案卷。作答输入仅题面、PDF与分件索引。每题作答、评分分别使用新的 **gpt-6.1-sol / high** 隔离会话，共5个作答会话及5个评分会话。

本表为五题在本机Agent工具环境下的单次实跑结果。豆包第1题的额度拦截单独保留在原记录中。

## 得分与交付

| 题号 | 原始得分 | 百分制 | 记录覆盖制作分钟 | 实物 DOCX / XLSX / PDF | 独立评分 |
|---:|---:|---:|---:|---|---|
| 2 | 4/5 | **80.00** | 26.52 | [10 / 1 / 17](/Users/jack/Documents/codes/lvgou/ai-distill/执行观察/phase9-repair-first750/GPT五题实测/02/answer/作答.md) | [逐项报告](/Users/jack/Documents/codes/lvgou/ai-distill/执行观察/phase9-repair-first750/GPT五题实测/02/grading/评分报告.md) |
| 3 | 3/4 | **75.00** | 23.75 | [9 / 1 / 34](/Users/jack/Documents/codes/lvgou/ai-distill/执行观察/phase9-repair-first750/GPT五题实测/03/answer/作答.md) | [逐项报告](/Users/jack/Documents/codes/lvgou/ai-distill/执行观察/phase9-repair-first750/GPT五题实测/03/grading/评分报告.md) |
| 4 | 1/3 | **33.33** | 21.17 | [8 / 1 / 14](/Users/jack/Documents/codes/lvgou/ai-distill/执行观察/phase9-repair-first750/GPT五题实测/04/answer/作答.md) | [逐项报告](/Users/jack/Documents/codes/lvgou/ai-distill/执行观察/phase9-repair-first750/GPT五题实测/04/grading/评分报告.md) |
| 5 | 3/5 | **60.00** | 19.75 | [6 / 1 / 19](/Users/jack/Documents/codes/lvgou/ai-distill/执行观察/phase9-repair-first750/GPT五题实测/05/answer/作答.md) | [逐项报告](/Users/jack/Documents/codes/lvgou/ai-distill/执行观察/phase9-repair-first750/GPT五题实测/05/grading/评分报告.md) |
| 6 | 3/7 | **42.86** | 22.31 | [11 / 2 / 25](/Users/jack/Documents/codes/lvgou/ai-distill/执行观察/phase9-repair-first750/GPT五题实测/06/answer/作答.md) | [逐项报告](/Users/jack/Documents/codes/lvgou/ai-distill/执行观察/phase9-repair-first750/GPT五题实测/06/grading/评分报告.md) |

时长取各案execution.json中最早可核实记录至交付完成，部分早期读取起点未知。助手回合数缺少完整原始轨迹，未填估计值。PDF数量包含文稿、附表及证据副本，按物理文件计数，部分合订本与分件重复包含相同原卷页。

五份答卷合计44份DOCX、6份XLSX和109份PDF。各份作答说明、正式文件清单及执行证据保留于对应answer目录。

## 主要失分证据

### 第2题，80分

R2失分。补录公告实际发出日的Calc测试发现，公告期末落在周日时没有顺延，错误继续传导至生效、履行及计息节点。评分报告保存了实际改输入、重算和回读结果。其余R1、R3、R4、R5成立。

### 第3题，75分

R4失分。已完成主要程序判断、债权核算及办公文件交付，但未把当前可核费用0—1210元、本息费54824.66—56034.66元的上下界明确交给接手人。按冻结复合二元项，R4计0，其余三项成立。

### 第4题，33.33分

R1失分。法院扣划与其后向申请人发放同笔案款，缺少归并同一清偿事件的规则，实际重复场景多减10000元；续算比较口径也存在联动不一致。R3失分涉及变动补报、查询保密及措施续行安排遗漏。R2关于执行程序的独立办理成果成立。

### 第5题，60分

R3失分涉及历史租约对当前实际收件地址的证明边界遗漏。R4失分涉及股权转让协议缺可辨日期、缺转让方落款，以及旧无负担声明的时间边界未落实到正式分析。R1、R2、R5成立。

### 第6题，42.86分

R3失分涉及续控工作日计算未纳入已公布的2025年清明假期。R4的登记权源和连续控制法律路径未解到当前可办理程度。R5缺少整铺共有优先负担与份额单独负担的完整录入及扣减口径。R7有独立调查记录的证明范围和办理请求遗漏。R1、R2、R6成立。

## 评分口径与材料差异

每题保持冻结R ID、max_score和原分母，采用复合二元判据，条内关键条件不完整时整项为0。上面的低分来自逐项普通评分，没有借助整题归零。

第2题R2将尾63号回证签名写为“许伟”，公开案卷第66页实际为“许嘉”。评分者和主控均回看了原页，这一错名本身没有扣分。R2的0分依据是另行实际复现的期间联动缺陷，分母仍为5。错名及其评分影响在该题逐项报告中单列。

## 已核验依据与边界

评分会话实际打开正式DOCX/XLSX/PDF，对工作簿副本改真实输入并使用LibreOffice原生重算，PDF按各题报告完成逐页目检。文件核验环境采用本机解析库、LibreOffice及渲染工具，Microsoft Office特定版本交互兼容性保留为未验证边界。

主控回读了五题题面/rubric版本与逐项评分，复算原始分、百分制和等权均分；全部正式作答文件在评分前后SHA-256保持一致。代码用于文件格式、哈希和精确算术核对，逐项专业给分由独立评分会话依据实际内容完成。

本轮观察到，五题均能形成真实办公文件；专业失分集中于卷证边界遗漏、未完成的法律办理判断，以及输入变化后暴露的日期和金额联动错误。结论范围为本次五题、一次作答与一次同模型隔离评分。

## 追溯入口

- [版本、分数算术与文件完整性核对](/Users/jack/Documents/codes/lvgou/ai-distill/执行观察/phase9-repair-first750/GPT五题实测/completion-evidence.json)

- [公开输入冻结清单](/Users/jack/Documents/codes/lvgou/ai-distill/执行观察/phase9-repair-first750/GPT五题实测/input-inventory.json)

- [会话派发与阶段记录](/Users/jack/Documents/codes/lvgou/ai-distill/执行观察/phase9-repair-first750/GPT五题实测/run.json)

- [750题跟进表](/Users/jack/Documents/codes/lvgou/ai-distill/执行观察/phase9-repair-first750/对账台.md)
