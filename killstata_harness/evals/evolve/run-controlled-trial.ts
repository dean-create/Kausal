// 私有可信入口；复用已批准的原 runner，不签发批准、不读取候选指令或重开 owner。
import { parseExperimentCLI } from "../runner/experiment-cli"
import { runApprovedExperiment } from "../runner/run-all"
import { ControlledTrialError, type TrialPin } from "../runner/controlled-trial"

export async function runControlledTrial(options: { trialPin: TrialPin; manifestPath: string; evalApprovalPath: string; outDirectory: string; offlineFixture?: string }) {
  const pin = options.trialPin
  if (!pin || Object.keys(pin).sort().join(" ") !== "path sha256" || typeof pin.path !== "string" || typeof pin.sha256 !== "string") throw new ControlledTrialError()
  const cli = parseExperimentCLI(["--manifest", options.manifestPath, "--approval", options.evalApprovalPath, "--out", options.outDirectory, ...(options.offlineFixture ? ["--offline-fixture", options.offlineFixture] : [])], "all")
  const verified = cli.factory.verify(cli.manifestPath, cli.approvalPath)
  if (!verified.schedule || verified.manifest.controlledTrial?.path !== pin.path || verified.manifest.controlledTrial.sha256 !== pin.sha256) throw new ControlledTrialError()
  return runApprovedExperiment(cli)
}
