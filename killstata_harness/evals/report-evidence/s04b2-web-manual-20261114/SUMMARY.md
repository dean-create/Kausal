# Ego Web 确认与产物下载

使用用户指定ego-browser v2.2.1，TaskSpace36（已finish关闭）。真实375px：fieldset默认min-inline-size:min-content使确认卡675.5px宽，截图/DOM复现；浏览器临时0反事实缩至302px后，只给Interaction.tsx fieldset加min-w-0。实际build types/Vite退出0，重载无inline override时302px、document375px；已人工看修前后图。

真实Web选择确认→提交→native工具返回→界面已确认/已结束；本段仅方案检查、不重复估计。过程文件列表显示原真实受管三产物，CSV通过浏览器download保存153B/SHA与原private捕获一致。第二fixture共2本地假模型请求/Provider0，Native child90830退出0且Bun测试驱动退出0，pending0/active空。

第一次界面fixture10分钟期限结束，Native86025已退出0但测试Bun残留，核PID/命令归属后仅终止86023；原图/日志保留，未把该情况称产品修复。Ego每轮CDP viewport会回1200，曾造成隐藏mobile下载链接零尺寸；实测该原因后同space恢复375，下载成功，未新开TaskSpace或清浏览器数据。生命周期边界后续S07有界复现，不能以本次fixture cleanup证明生产stop已修。

完整本地会话日志 .cache/s04b2-web-manual-20261114 与 .cache/s04b2-web-manual-02-20261114。无真实Provider/私有Excel/全套UI重跑。新默认base仅提示新workspace使用实际工具与私有来源，不为旧thread换snapshot；真实模型提示效果待后验。
