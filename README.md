# 共同问诊录音的分段加密与授权交付

门诊的录音归档以块、发言标注及索取请求定位。所有样本均由程序生成。 所有机构、人员、资料和回执均为合成演练数据。

## 本地资料

- `samples/audio-manifest.json`。归档使用单声道 16-bit PCM WAV，采样率 8000 Hz。startMs 是同一录音的绝对毫秒位置，块可能重叠。SHA-256 是整个 WAV 文件的摘要。
- `samples/speakers.json`。带修订的归属标注使用半开毫秒区间。没有替代关系的标注允许同时出现，subject 决定敏感归属。
- `samples/listening-requests.json`。领取范围使用同样时间坐标。依据说明签收所关联的原始会话。保全是档案室的保管安排。

两个 WAV 都是软件生成的短音调，用于标定区间，无语音和人声。音频时坐标以毫秒为单位。块的重叠时段来自同一次合成录音，无重复录音含义。标注修订只覆盖相同标注 id。

## 使用资料

使用 Node.js 22.23.4。项目资料工具只使用 Node.js 标准库。

`npm run samples` 读取本地资料清单并显示每类来源的记录数。

`npm test` 核对资料可读取以及来源之间的引用或文件格式。

## 本地应用

`src/` 是一个只依赖 Node.js 标准库的本地资料应用，供档案员在单机上办理听取申请。

```bash
export CVAULT_PASSPHRASE='至少 8 个字符的口令'
node src/cli.js init    --dir ./vault
node src/cli.js import  --dir ./vault --manifest samples/audio-manifest.json --samples samples
node src/cli.js annotate --dir ./vault --file samples/speakers.json

# 陪同人乙申请听取说明（为其与患者甲的发言取得授权）
node src/cli.js grant   --dir ./vault --session S-11 --reader 陪同人乙 \
  --subjects 患者甲,陪同人乙 --range 0,2000 --purpose 说明查阅
node src/cli.js deliver --dir ./vault --request LR-0001   # 返回交付回执
node src/cli.js note    --dir ./vault --receipt R-0002    # 说明稿：可听范围与遮蔽时段
node src/cli.js verify  --dir ./vault --receipt R-0002    # 正式核验
```

`node src/cli.js help` 列出全部命令（授权调整、撤回、草稿发布、领取、留存、解除留存、覆盖统计、检索、日志、导出）。

### 处理规则

- **原音拼装**：同一会话的音频块按绝对时间拼成一条时间轴；重叠时段逐样本核对，只保留一份。不一致说明来源冲突，直接拒绝，不猜测。
- **归属**：同一标注 id 只取最高修订；最高修订若有两份内容不同、彼此没有替代关系的记录，该 id 视为冲突。归属缺口与冲突时段一律遮蔽，不默认归入当前患者或任何在场者。
- **同时发言**：一段里有多个在场主体时，须对每个主体都获授权才呈现原音；否则整段遮蔽并在说明中给出时间段，不透露谁在说什么。
- **留存与授权分离**：留存（hold）是档案室保管安排，播放授权（request）是另一件事。授权变化不会删除留存底稿，留存也不扩大任何人的听取范围。
- **授权调整**：调整或撤回授权会立即撤回尚未领取的草稿与已发布剪辑；已领取的记录保持原范围与当时的授权快照，并登记需跟进的时间范围。同一录音上的其他合法申请继续按自己的授权办理。
- **归属更正**：草稿就地更新并保留回执；已发布未领取的剪辑由新版替代（旧回执保留当时内容）；已领取记录不改写，另记 `recheck` / `available-after-correction` 跟进项。核验结果同时给出交付时与当前的归属版本和摘要。
- **说明覆盖**：按时间轴合并留存区间，重叠音频块的同一时段只计一次。
- **加密**：原件与按授权生成的私密片段都用 AES-256-GCM 加密落盘，每份文件使用独立内容密钥（由主密钥经 HMAC 派生）；主密钥经 scrypt 从口令派生，磁盘上只存盐与参数。文件名是带密钥的摘要前缀，不暴露其对应哪段原音。解除一份留存不会删除其他合法目的仍依赖的材料，原件永不因授权变化而删除。
- **检索与日志**：日常检索和审计日志只写回执编号、状态与毫秒范围，不写姓名、会话或用途内容。

### 目录结构

```
src/time.js         半开区间运算（合并、求交、相减、去重计量）
src/crypto.js       AES-256-GCM 封装、scrypt 派生、带密钥地址
src/wav.js          WAV 解析/编码、块拼装、按区间切片
src/annotations.js  修订解析、冲突识别、按主体切段、授权评估
src/store.js        加密资料库（状态、原件、片段）
src/service.js      档案业务：导入、授权、交付、留存、更正、核验
src/cli.js          命令行入口
test/               资料核对与业务规则测试
```
