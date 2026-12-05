# linux/host/image/image-digest.py FILE.efi - the SHA-256 Authenticode hash of a PE file: what firmware extends PCR 4
# with when it starts the file, and so the value the relay lists for a host image. Assumes the signature is the last
# thing in the file, as sbsign leaves it.
import sys,hashlib,struct
b=open(sys.argv[1],'rb').read()
pe=struct.unpack_from('<I',b,0x3c)[0]; opt=pe+24; magic=struct.unpack_from('<H',b,opt)[0]
ck=opt+64; dd=opt+(112 if magic==0x20b else 96); cert=dd+8*4
coff,csz=struct.unpack_from('<II',b,cert)
end=coff if coff else len(b)
h=hashlib.sha256(); h.update(b[:ck]); h.update(b[ck+4:cert]); h.update(b[cert+8:end])
print(h.hexdigest())
