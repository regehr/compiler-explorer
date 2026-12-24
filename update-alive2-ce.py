#!/usr/bin/env python3
"""Update the Alive2 Compiler Explorer instance to the latest LLVM main, Alive2 arm-tv and VeIR main.

Run as yourself (not root); it calls sudo only for the steps that touch /opt and systemd.

The tools are built and tested into a new directory /opt/compiler-explorer/releases/<timestamp>, and Compiler Explorer
itself is rebuilt from this checkout. Only once that has fully succeeded are the latest-llvm, alive2 and veir symlinks
in /opt/compiler-explorer switched over to the new release and the service restarted. If the site then doesn't work, the
symlinks are switched back.
"""

import getpass
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

LLVM_SRC = Path.home() / "llvm-project"
LLVM_BUILD = LLVM_SRC / "build"
ALIVE2_SRC = Path.home() / "alive2"
ALIVE2_BUILD = ALIVE2_SRC / "build"
ALIVE2_REPO = "https://github.com/regehr/alive2.git"
# arm-tv is a superset of master that adds backend-tv, the AArch64/RISC-V backend translation validator
ALIVE2_BRANCH = "arm-tv"
VEIR_SRC = Path.home() / "veir"
VEIR_REPO = "https://github.com/opencompl/veir.git"

CE_SRC = Path(__file__).resolve().parent
CE_URL = "http://127.0.0.1:10240/ce"
# Compilers the restarted site has to offer, at least one from each of the things updated here
CE_COMPILERS = {"alive", "llubi", "veir-interpret-llvm", "veir-interpret-mlir"}
CE_START_TIMEOUT = 120

# The Alive2 binaries Compiler Explorer runs, built and installed into each release
ALIVE2_TOOLS = ["alive-tv", "alive-exec", "backend-tv"]

# Leave most cores to the running Compiler Explorer instance
JOBS = 16

OPT = Path("/opt/compiler-explorer")
RELEASES = OPT / "releases"

ALIVE_TEST = """
define i32 @src(i32 %x) {
  %y = add i32 %x, 0
  ret i32 %y
}
define i32 @tgt(i32 %x) {
  ret i32 %x
}
"""
ALIVE_EXEC_TEST = """
define i32 @main() {
  %x = add i32 40, 2
  ret i32 %x
}
"""
# Something both lifters handle; backend-tv checks the lifted assembly against this as the source
BACKEND_TV_TEST = """
define i32 @f(i32 %x, i32 %y) {
  %s = add i32 %x, %y
  %r = shl i32 %s, 1
  ret i32 %r
}
"""
VEIR_TEST = """
define i32 @main() {
  %x = add i32 40, 2
  ret i32 %x
}
"""
VEIR_TEST_OUTPUT = "Program output: #[0x0000002a#32]"
CLANG_TEST = "#include <stdint.h>\nint32_t f(int32_t x) { return x + 1; }\n"


class Failed(Exception):
    pass


def step(msg):
    print(f"\n==> {msg}", flush=True)


def run(cmd, what, **kwargs):
    try:
        return subprocess.run([str(c) for c in cmd], check=True, **kwargs)
    except (subprocess.CalledProcessError, FileNotFoundError) as e:
        raise Failed(f"{what} failed: {e}")


def git_pull(repo, branch):
    head = run(["git", "-C", repo, "rev-parse", "--abbrev-ref", "HEAD"], f"reading branch of {repo}",
               capture_output=True, text=True).stdout.strip()
    if head != branch:
        raise Failed(f"{repo} is on branch '{head}', expected '{branch}'")
    run(["git", "-C", repo, "pull", "--ff-only", "origin", branch], f"git pull in {repo}")


def point_symlink(name, release):
    """Atomically point /opt/compiler-explorer/<name> at releases/<release>/<name>."""
    link = OPT / name
    if link.exists() and not link.is_symlink():
        # First run only: the old layout had real directories here
        run(["sudo", "mv", "-T", link, OPT / f"{name}.orig"], f"moving old {link} aside")
    tmp = OPT / f".{name}.new"
    run(["sudo", "ln", "-sfn", f"releases/{release}/{name}", tmp], f"creating symlink for {name}")
    run(["sudo", "mv", "-T", tmp, link], f"switching {link}")


def switch_to(releases):
    """Point each symlink at its release, given as {name: release}, and restart Compiler Explorer."""
    for name, release in releases.items():
        point_symlink(name, release)
    # It reads compiler versions, and starts with an empty result cache, only at startup
    run(["sudo", "systemctl", "restart", "compiler-explorer"], "restarting compiler-explorer")


def ce_request(path, body=None):
    request = urllib.request.Request(CE_URL + path, data=json.dumps(body).encode() if body else None,
                                     headers={"Accept": "application/json", "Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=60) as response:
        return json.load(response)


def check_site(generic_mlir):
    """Wait for the restarted site, then check it has the compilers it should and can run something with VeIR."""
    deadline = time.time() + CE_START_TIMEOUT
    while True:
        try:
            found = {compiler["id"] for compiler in ce_request("/api/compilers?fields=id")}
            break
        except (OSError, ValueError) as e:
            if time.time() > deadline:
                raise Failed(f"the site did not come up within {CE_START_TIMEOUT}s: {e}")
            time.sleep(1)
    if missing := CE_COMPILERS - found:
        raise Failed(f"the site is missing these compilers: {', '.join(sorted(missing))}")
    for lang, source in (("llvm", VEIR_TEST), ("mlir", generic_mlir)):
        compiler = f"veir-interpret-{lang}"
        try:
            result = ce_request(f"/api/compiler/{compiler}/compile", {"source": source, "lang": lang, "options": {}})
        except (OSError, ValueError) as e:
            raise Failed(f"compiling with {compiler} on the site failed: {e}")
        output = "\n".join(line["text"] for line in result.get("asm", []) + result.get("stderr", []))
        if VEIR_TEST_OUTPUT not in output:
            raise Failed(f"{compiler} gave unexpected output on the site:\n{output}")


def preflight():
    if os.geteuid() == 0:
        raise Failed("run this as your normal user, not root (it uses sudo where needed)")
    me = getpass.getuser()
    not_mine = run(["find", LLVM_BUILD, "!", "-user", me, "-print", "-quit"], "checking build dir ownership",
                   capture_output=True, text=True).stdout.strip()
    if not_mine:
        raise Failed(f"{not_mine} is not owned by {me} (left over from a 'sudo ninja install'?).\n"
                     f"Fix once with: sudo chown -R {me}:{me} {LLVM_SRC}")
    run(["sudo", "-v"], "sudo")


def main():
    start = time.time()
    release = time.strftime("%Y%m%d-%H%M%S")
    rel = RELEASES / release
    me = getpass.getuser()

    step("Preflight checks")
    preflight()

    step("Pulling LLVM main")
    git_pull(LLVM_SRC, "main")

    step(f"Pulling Alive2 {ALIVE2_BRANCH}")
    if not ALIVE2_SRC.exists():
        run(["git", "clone", "-b", ALIVE2_BRANCH, ALIVE2_REPO, ALIVE2_SRC], "cloning Alive2")
    git_pull(ALIVE2_SRC, ALIVE2_BRANCH)

    step("Pulling VeIR main")
    if not VEIR_SRC.exists():
        run(["git", "clone", VEIR_REPO, VEIR_SRC], "cloning VeIR")
    git_pull(VEIR_SRC, "main")

    step("Building LLVM")
    run(["ninja", "-C", LLVM_BUILD, "-j", JOBS], "LLVM build")

    step(f"Installing LLVM into {rel}/latest-llvm")
    run(["sudo", "install", "-d", "-o", me, "-g", me, rel], f"creating {rel}")
    run(["cmake", "--install", LLVM_BUILD, "--prefix", rel / "latest-llvm"], "LLVM install")

    step("Building Alive2 against the new LLVM")
    # LLVM moves to a new directory every run, so start from a clean Alive2 build dir
    shutil.rmtree(ALIVE2_BUILD, ignore_errors=True)
    # Alive2 builds with -Werror, and GCC 12 has false-positive -Wrestrict warnings in libstdc++'s std::string;
    # Alive2 puts our CMAKE_CXX_FLAGS after its own, so -Wno-error wins.
    # backend-tv's lifter, which arm-tv links into every tool, includes LLVM's private AArch64 and RISC-V headers
    # (some of them generated), and cmake --install doesn't ship those. Take them from the source and build trees
    # that were just installed, so they match exactly. Only headers come from there: linking and RPATH still use
    # the release, because the build tree's shared libraries change under us on the next run.
    private_includes = [LLVM_SRC / "llvm/lib", LLVM_SRC / "llvm/lib/Target/AArch64",
                        LLVM_SRC / "llvm/lib/Target/RISCV",
                        LLVM_BUILD / "lib", LLVM_BUILD / "lib/Target/AArch64",
                        LLVM_BUILD / "lib/Target/RISCV"]
    cxx_flags = " ".join(["-Wno-error", *(f"-I{d}" for d in private_includes)])
    # ASLP needs ANTLR, aslp-cpp and a running aslp-server; without it the AArch64 lifter uses its own semantics
    run(["cmake", "-G", "Ninja", "-S", ALIVE2_SRC, "-B", ALIVE2_BUILD, "-DCMAKE_BUILD_TYPE=Release", "-DBUILD_TV=1",
         "-DENABLE_ASLP=OFF", f"-DCMAKE_CXX_FLAGS={cxx_flags}", f"-DLLVM_DIR={rel}/latest-llvm/lib/cmake/llvm"],
        "Alive2 configure")
    run(["ninja", "-C", ALIVE2_BUILD, "-j", JOBS, *ALIVE2_TOOLS], "Alive2 build")
    (rel / "alive2" / "build").mkdir(parents=True)
    for tool in ALIVE2_TOOLS:
        shutil.copy2(ALIVE2_BUILD / tool, rel / "alive2" / "build" / tool)

    step("Building VeIR")
    # Lake has no -j; it takes its number of jobs from Lean's thread pool
    run(["lake", "build", "veir-interpret"], "VeIR build", cwd=VEIR_SRC,
        env={**os.environ, "LEAN_NUM_THREADS": str(JOBS)})
    (rel / "veir" / "bin").mkdir(parents=True)
    shutil.copy2(VEIR_SRC / ".lake/build/bin/veir-interpret", rel / "veir/bin/veir-interpret")
    # veir-interpret has no --version, so Compiler Explorer reads this instead
    commit = run(["git", "-C", VEIR_SRC, "describe", "--always", "--dirty", "--exclude=*"], "reading VeIR commit",
                 capture_output=True, text=True).stdout.strip()
    date = run(["git", "-C", VEIR_SRC, "log", "-1", "--format=%cs"], "reading VeIR commit date",
               capture_output=True, text=True).stdout.strip()
    (rel / "veir/bin/VERSION").write_text(f"VeIR {commit} ({date})\n")

    step("Smoke-testing the new release")
    run([rel / "latest-llvm/bin/clang", "-O2", "-S", "-emit-llvm", "-x", "c", "-", "-o", "/dev/null"],
        "clang smoke test", input=CLANG_TEST, text=True)
    with tempfile.NamedTemporaryFile("w", suffix=".ll") as f:
        f.write(ALIVE_TEST)
        f.flush()
        out = run([rel / "alive2/build/alive-tv", f.name], "alive-tv smoke test", capture_output=True, text=True).stdout
    if "seems to be correct" not in out:
        raise Failed(f"alive-tv smoke test gave unexpected output:\n{out}")
    with tempfile.NamedTemporaryFile("w", suffix=".ll") as f:
        f.write(ALIVE_EXEC_TEST)
        f.flush()
        # alive-exec exits with the interpreted program's return value (42 here), so don't treat that as failure
        try:
            res = subprocess.run([rel / "alive2/build/alive-exec", f.name], capture_output=True, text=True)
        except OSError as e:
            raise Failed(f"alive-exec smoke test failed: {e}")
    if res.returncode != 42 or "Returned #x0000002a / non-poison=true" not in res.stdout:
        raise Failed(f"alive-exec smoke test gave unexpected result (exit {res.returncode}):\n{res.stdout}{res.stderr}")
    with tempfile.NamedTemporaryFile("w", suffix=".ll") as f:
        f.write(BACKEND_TV_TEST)
        f.flush()
        for backend in ("aarch64", "riscv64"):
            out = run([rel / "alive2/build/backend-tv", "--terse", f"--backend={backend}", f.name],
                      f"backend-tv {backend} smoke test", capture_output=True, text=True).stdout
            if "seems to be correct" not in out:
                raise Failed(f"backend-tv {backend} smoke test gave unexpected output:\n{out}")
    imported = run([rel / "latest-llvm/bin/mlir-translate", "--import-llvm"], "mlir-translate smoke test",
                   input=VEIR_TEST, capture_output=True, text=True).stdout
    generic = run([rel / "latest-llvm/bin/mlir-opt", "--mlir-print-op-generic", "--mlir-print-local-scope"],
                  "mlir-opt smoke test", input=imported, capture_output=True, text=True).stdout
    out = run([rel / "veir/bin/veir-interpret"], "veir-interpret smoke test", input=generic, capture_output=True,
              text=True).stdout
    if VEIR_TEST_OUTPUT not in out:
        raise Failed(f"veir-interpret smoke test gave unexpected output:\n{out}")
    run(["sudo", "chown", "-R", "root:root", rel], "making the release root-owned")

    step("Building Compiler Explorer")
    # In place, but the running server has already loaded its code
    run(["npm", "run", "webpack"], "Compiler Explorer frontend build", cwd=CE_SRC)
    run(["npm", "run", "ts-compile"], "Compiler Explorer server build", cwd=CE_SRC)

    # Everything below touches production
    step("Switching production to the new release and restarting Compiler Explorer")
    # alive2 first: the new Alive2 tools link against its own release's LLVM by absolute path, so the two
    # switches never leave a mismatched pair in service
    names = ["alive2", "latest-llvm", "veir"]
    old = {name: Path(os.readlink(OPT / name)).parent.name for name in names if (OPT / name).is_symlink()}
    old_release = old.get("latest-llvm")
    try:
        switch_to({name: release for name in names})
        step("Checking the site")
        check_site(generic)
    except Failed as e:
        if not old:
            raise Failed(f"{e}\nThere is no previous release to go back to, so the site is still on {release}.")
        step("Going back to the previous release")
        try:
            switch_to(old)
        except Failed as e2:
            raise Failed(f"{e}\nGoing back to the previous release failed too, so the site needs attention: {e2}")
        raise Failed(f"{e}\nThe site is back on the previous tools ({old_release}), but with the new build of Compiler "
                     f"Explorer.\nThe release that failed is in {rel}.")

    step("Removing old releases (keeping this one and the previous one)")
    for d in RELEASES.iterdir():
        if d.name not in (release, old_release):
            run(["sudo", "rm", "-rf", d], f"removing {d}")

    mins = (time.time() - start) / 60
    print(f"\nDone in {mins:.0f} min. Now serving release {release}.")
    if old_release:
        print(f"To roll back: point the latest-llvm, alive2 and veir symlinks in {OPT} at releases/{old_release}/ "
              "and restart compiler-explorer.")


if __name__ == "__main__":
    try:
        main()
    except Failed as e:
        print(f"\n*** Update failed: {e}", file=sys.stderr)
        print("*** If this happened before 'Switching production' above, the running site was not changed.",
              file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        print("\n*** Interrupted.", file=sys.stderr)
        sys.exit(1)
