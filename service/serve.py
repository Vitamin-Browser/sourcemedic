import sys
from scripts.server import main

if __name__ == '__main__':
    sys.exit(main(['--athelas-only', *sys.argv[1:]]))
