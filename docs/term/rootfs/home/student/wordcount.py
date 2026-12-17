# Reads a text file, counts the words, and writes the result to a new file.
import sys

filename = sys.argv[1] if len(sys.argv) > 1 else "data/poem.txt"
with open(filename) as f:
    words = f.read().lower().split()

counts = {}
for w in words:
    w = w.strip(".,;:!?\"'")
    counts[w] = counts.get(w, 0) + 1

with open("counts.txt", "w") as out:
    for word, n in sorted(counts.items(), key=lambda kv: -kv[1]):
        out.write(f"{n:3} {word}\n")

print(f"{len(words)} words, {len(counts)} different. Result written to counts.txt")
