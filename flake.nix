{
  description = "steel-pi - Pi.dev plugin monorepo";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs =
    { nixpkgs, ... }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
      pkgsFor = system: import nixpkgs { inherit system; };
    in
    {
      devShells = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
        in
        {
          default = pkgs.mkShell {
            packages = with pkgs; [
              git

              # Gate tools: scripts/dev and the commit hook run these.
              nixfmt
              shellcheck
              shfmt
              markdownlint-cli2
              typos
              statix
              deadnix
              actionlint
              gitleaks
              taplo
              yamlfmt
              osv-scanner
              nodejs
              biome
              typescript

              # Quality-of-life tools, not part of any gate.
              difftastic
              ripgrep
              fd
              lcov
              nvd
            ];
            # scripts/ holds the repo's own commands; they go on PATH as live
            # files, so editing one needs no shell reload. The hook also
            # registers the check-only commit hooks and the blame-skip list;
            # `git config` is a no-op outside a checkout, so this is safe in
            # CI too.
            shellHook = ''
              root=$(git rev-parse --show-toplevel 2>/dev/null || echo "$PWD")
              export PATH="$root/scripts:$PATH"
              git config core.hooksPath .githooks 2>/dev/null || true
              git config blame.ignoreRevsFile .git-blame-ignore-revs 2>/dev/null || true
            '';
          };
        }
      );

      formatter = forAllSystems (system: (pkgsFor system).nixfmt-tree);
    };
}
