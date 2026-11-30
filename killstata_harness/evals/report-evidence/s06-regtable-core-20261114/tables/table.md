| Term | sm-cluster (exploratory) | lm-panel (exploratory) | pf-fe (exploratory) |
| --- | --- | --- | --- |
| Intercept | -0.231 | — | — |
| (SE) | (0.197) | — | — |
| x | 2.498*** | 2.412*** | 2.412*** |
| (SE) | (0.128) | (0.218) | (0.207) |
| c | — | 0.935*** | 0.935*** |
| (SE) | — | (0.193) | (0.181) |
| N (statistical) | 47 | 47 | 47 |
| Rows used (physical) | 47 | 47 | 47 |
| Fixed effects | ? | ["entity","year"] | ["entity","year"] |
| Clusters (variable: groups) | ? [(groups)]: 8 | ? [(clusters)]: 8 | entity: 8, year: 6 |
| Covariance type | cluster | Clustered | CRV |
| Covariance detail | ? | ? | CRV1 |
| Inference distribution | t | t | t |
| Inference df | 7.000 | 32.000 | 5.000 |
| CI level | 0.950 | 0.950 | 0.950 |
| Small-sample configuration | {"adjust_df":true,"use_correction":true} | {"debiased":true,"extra_df":13,"group_debias":false,"scale":1.46875} | {"df_k":3,"effective_G":[6,6,6],"ssc":[1.2545454545454544,1.2545454545454544,-1.2545454545454544]} |
| Inference configuration | {"cov_type":"cluster","use_t":true} | {"cov_type":"Clustered"} | {"is_iv":false,"method":"feols","ssc":{"G_adj":true,"G_df":"min","k_adj":true,"k_fixef":"nonnested"},"vcov_detail":"CRV1","vcov_type":"CRV"} |
| R2 | 0.824 | 0.903 | 0.923 |
| Within R2 | ? | 0.902 | 0.903 |
