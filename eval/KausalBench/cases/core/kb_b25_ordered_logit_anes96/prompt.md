请基于 1996 年美国全国选举调查数据 `anes96.csv`（N = 944），以 7 级有序党派认同 `PID`（0 到 6）为被解释变量，估计有序 Logit 模型（Ordered Logit，无截距项，含 6 个递增阈值截点）：
`PID ~ selfLR + income + age + educ`
请报告有效样本量（944）、`selfLR` 与 `income` 的有序 Logit 估计系数和极大似然标准误，以及第一阈值截点 `cut_0_1`。
