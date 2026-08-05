#!/bin/sh

uuid="$1"

files=()
while IFS= read -r -d '' f; do
  files+=("$f")
done < <(rg -0 -l --glob "*.md" -F "[[$uuid|" "/home/yul/Documents/vault101")

if [ "${#files[@]}" -eq 0 ]; then
  echo "Aucun lien [[${uuid}|...]] trouvé dans vault (/*.md)."
  exit 0
fi

printf '%s\n' "${files[@]}"

perl -0777 -i -pe 's/\[\[\Q'"$uuid"'\E\|([^\]]+)\]\]/$1/g' "${files[@]}"

echo "OK: remplacé dans ${#files[@]} fichier(s)."
