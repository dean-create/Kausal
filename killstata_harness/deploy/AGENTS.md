# Deploy（Linux Alpha 容器与沙箱验证）

- 存放 Linux alpha 容器配置与沙箱验证测试（`Dockerfile.alpha`、`docker-compose.alpha.yml`、`linux-sandbox.test.ts`、`platform-linux.test.ts`）。
- 容器保持非 root（`USER node`）、不把 API 密钥或 `token.md` 打入镜像、不关闭沙箱隔离。
- 当前 Linux 发行与托管 alpha 尚未验收（见 `docs/platform-linux.md`、`docs/install.md`）；`Dockerfile.alpha` 已补齐 `COPY packages/launcher/package.json`（含 `apps/gateway`、`apps/web`、`packages/{contract,model-adapter,launcher}` 全部 workspace 清单）。
