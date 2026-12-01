#!/bin/zsh
# Makes the HDR test clips locally (no download): 640x360, 3 s, 25 fps, 10-bit HEVC in .mov.
# The picture: a colour gradient (top), four neutral steps (bottom) and one bright disc.
# Code values are written straight in the HDR signal (HLG or PQ), BT.2020, limited range.
set -e
FF=${FF:-ffmpeg}
make() { # $1 name, $2 transfer, $3 gradient max, $4 disc, $5..$8 steps (10-bit code values), $9 extra x265 params
  local expr_r="if(lt(hypot(X-520\,Y-90)\,30)\,${4}\,if(gte(Y\,270)\,if(lt(X\,160)\,$5\,if(lt(X\,320)\,$6\,if(lt(X\,480)\,$7\,$8)))\,$3*X/W))"
  local expr_g="if(lt(hypot(X-520\,Y-90)\,30)\,${4}\,if(gte(Y\,270)\,if(lt(X\,160)\,$5\,if(lt(X\,320)\,$6\,if(lt(X\,480)\,$7\,$8)))\,$3*Y/270))"
  local expr_b="if(lt(hypot(X-520\,Y-90)\,30)\,${4}\,if(gte(Y\,270)\,if(lt(X\,160)\,$5\,if(lt(X\,320)\,$6\,if(lt(X\,480)\,$7\,$8)))\,$3*(1-X/W)))"
  $FF -hide_banner -loglevel error -y -f lavfi -i "color=c=black:s=640x360:r=25:d=3,format=gbrp10le,geq=r='$expr_r':g='$expr_g':b='$expr_b',setparams=color_primaries=bt2020:color_trc=${2}:colorspace=gbr:range=pc,scale=out_color_matrix=bt2020:out_range=tv:in_primaries=bt2020:out_primaries=bt2020:in_transfer=${2}:out_transfer=${2},format=yuv420p10le" \
    -c:v libx265 -tag:v hvc1 -x265-params "log-level=error:colorprim=bt2020:transfer=${2}:colormatrix=bt2020nc:range=limited${9}" \
    -color_primaries bt2020 -color_trc $2 -colorspace bt2020nc -color_range tv -an "$1"
}
# With arguments: one clip, as `make` takes them (for trying other metadata).
if [[ $# -gt 0 ]]; then make "$@"; exit; fi
# HLG: gradient to 0.75 (reference white), disc at 1.0 (the peak), steps 0.19 0.38 0.56 0.75.
make hlg-gradient.mov arib-std-b67 767 1023 192 384 576 767
# PQ: gradient to 0.58 (about 203 nits, reference white), disc at 0.75 (about 1000 nits).
# With HDR10 metadata as a real PQ file has it: mastered on a 1000-nit display, MaxCLL 1000, MaxFALL 400.
make pq-gradient.mov smpte2084 593 767 148 297 445 593 ":master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400"
