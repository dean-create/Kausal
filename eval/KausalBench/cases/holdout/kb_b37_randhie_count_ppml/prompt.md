请使用经典 RAND 医疗保险实验数据 `randhie.csv`（Cameron & Trivedi 计数数据基准），研究医疗共付率（`lncoins`）和个人免赔额计划（`idp`）对门诊就诊次数（`mdvis`，含零值计数）的影响。

请估计 **泊松伪极大似然模型（PPML）**：
`mdvis ~ lncoins + idp + lpi + fmde + physlm + disea + hlthg + hlthf + hlthp`
采用异方差稳健（HC1）标准误，汇报 `lncoins` 与 `idp` 的 PPML 系数、稳健标准误及有效样本量。
