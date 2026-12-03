# 共享动力站的批次用能见证与绿色服务声明

## 现场资料

topology 以合成时刻 at 表示支路实际变化，站点方向由 channel 的 in 或 return 给出。meters 的 total 为代次内累计，directional 可分别读输入/回送。jobs 为工位实际开工停工。allocation 的 confirmed 是实际生效的客户可再生专属份额，accounts 是已经交付的按能量范围声明。

topology 的实际连接更正从 newAt 起适用。共同总量只有归属可证时才允许拆给各批，meteseating 的 return 是回送测量，不自动等同已转供另一线。claims 的证据必须按客户实际用途（总量或来源）验收。

## 本地终端

使用 Node.js 24，所有设备、工位及订单标识均为合成数据。启动将监听回环地址的临时端口，并输出含 port 的 JSON。需要固定本地端口时使用第二个参数。多个终端可以分别启动，可从下列现场资料拆分出各自所需的数据流。

    node tools/station.mjs inputs.json
    npm test

本地通讯使用 TCP 和逐行 UTF-8 JSON。按流名读取的请求包含 op=read、stream、cursor、size。游标是从 0 开始的数组位置，页长取 1 至 100。替身回复 kind=page、stream、next、end、records。一页读取未推进其他连接，游标不是业务时间。

送入替身的指令包含 op=submit、id 和 data。终端把收到的内容写到自己的标准输出，并回 kind=receipt 及原 id。收讫仅表示消息抵达终端，业务行为及设备结果由对应来件证明。

## 设备服务（本地实办）

    node tools/service.mjs inputs.json        # 监听回环临时端口，输出 {"port":…}
    npm run demo                              # 两路计量端、工位、交付方、声明接收方全流程演示

协议与替身一致（op=read / op=submit），区别是 submit 会真正落账：回执在 kind=receipt、id 之外附带 appended（写入的流与位置）和 notices（业务退件标识）。协议形状错误回 error；业务规则不满足记 notices 流。份额、声明、核对答复、退件都是对应流里的新记录，各终端按游标分页读取。

### 动作（data.kind，按角色分）

- 计量端：reading（表计报文）、meter-swap（补交换表，旧表末读数与新表起读数同台登记）、meter-fault（故障起止）、source-correction（来源更正，从 newAt 起适用）
- 工位：job-start / job-stop（实际开工停工）、reserve（用能资格预订，明确来源、窗口、能否改期）、claim（声明请求）
- 交付方：contract（绿电合同来件）、confirm（确认份额，可部分确认）、reschedule（改期，仅限约定可改期的份额）、deliver（交付声明）、revise（修订，只追加 revision，原记录不动）
- 声明接收方：recheck（先核对已证范围）、reference（后续订单引用已交付声明）

### 归集语义

- 区间一律半开 [from,to)；同一表计代次（同一表 id）的相邻读数才可作差，旧表差总量、新表差进/回。
- 作差区间跨拓扑切换（含更正后的 newAt）、跨故障期或读数回退 → 该段不可归属，只记缺口。
- 共线期间的总量只进共线池：主表证据覆盖整段时，支路上限 = 主表总量 − 其他支线已证量；未拆分前不计入任一支线。同一块表换到支线后，旧来的累计报文不影响两条线后来的可用份额。
- 支路已证量 = 本线表计证据之和；证据段须完整落在窗口内，累计量不截断拆分。
- 回送测量不自动等同已转供另一线：回送节省只凭本线证据签发，同一份节省不能签给两个订单。
- 交付声明只签已证范围；总量上限未证时只能按已证量签（上下限相等）。要求特定供能源的声明，核对与交付都以已确认专属份额为限，并列出当前还缺什么。
- 已交付声明不可改：修订追加 revision 记录，原依据保留。reference 答复该声明原依据、哪一段可用、哪一段须补采、现有实物工件能否先交（未被撤回的声明可先交）。
