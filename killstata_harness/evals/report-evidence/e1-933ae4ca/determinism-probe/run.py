import sys, hashlib, warnings; warnings.filterwarnings("ignore")
import pandas as pd, pyfixest as pf
from killstata_econometrics_engine.research import save_result
df = pd.read_csv(sys.argv[1])
m = pf.feols("y ~ x + z | firm + year", data=df, vcov={"CRV1": "firm"})
save_result(m, "r.json", data=df, label="t")
print(hashlib.sha256(open("r.json","rb").read()).hexdigest()[:12])
