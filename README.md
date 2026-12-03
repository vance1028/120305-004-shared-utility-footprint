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
