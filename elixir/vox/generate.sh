#!/bin/sh
set -eu
cd "$(dirname "$0")"
python - <<'PYTHON'
from importlib.metadata import version
if version("grpcio-tools") != "1.80.0":
    raise SystemExit("Install grpcio-tools==1.80.0 before generating bindings")
PYTHON
mkdir -p _build lib/generated
mix deps.compile protobuf
cat > _build/protoc-gen-elixir <<'PLUGIN'
#!/bin/sh
exec elixir -pa _build/dev/lib/protobuf/ebin -e 'Application.ensure_all_started(:protobuf); Protobuf.Protoc.CLI.main([])'
PLUGIN
chmod +x _build/protoc-gen-elixir
python -m grpc_tools.protoc -I../../proto --plugin=protoc-gen-elixir=_build/protoc-gen-elixir --elixir_out=plugins=grpc:lib/generated ../../proto/vox.proto
python - <<'PYTHON'
from pathlib import Path
from hashlib import sha256
digest = sha256(Path("../../proto/vox.proto").read_bytes()).hexdigest()
source = Path("lib/generated/vox/vox.pb.ex")
source.write_text(f"# Generated from proto/vox.proto. Do not edit.\n# vox.proto SHA-256 {digest}\n" + source.read_text())
PYTHON
mix format lib/generated/vox/vox.pb.ex
python - <<'PYTHON'
from pathlib import Path
from hashlib import sha256
source = Path("lib/generated/vox/vox.pb.ex")
Path(f"{source}.sha256").write_text(f"{sha256(source.read_bytes()).hexdigest()}  {source}\n")
PYTHON
