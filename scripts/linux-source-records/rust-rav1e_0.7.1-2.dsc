-----BEGIN PGP SIGNED MESSAGE-----
Hash: SHA256

Format: 3.0 (quilt)
Source: rust-rav1e
Binary: librust-rav1e-dev, librav1e0, librav1e-dev, rav1e
Architecture: any
Version: 0.7.1-2
Maintainer: Debian Rust Maintainers <pkg-rust-maintainers@alioth-lists.debian.net>
Uploaders:  Sebastian Ramacher <sramacher@debian.org>
Homepage: https://github.com/xiph/rav1e
Standards-Version: 4.5.1
Vcs-Browser: https://salsa.debian.org/rust-team/debcargo-conf/tree/master/src/rav1e
Vcs-Git: https://salsa.debian.org/rust-team/debcargo-conf.git [src/rav1e]
Testsuite: autopkgtest
Testsuite-Triggers: dh-cargo, librust-assert-cmd-2+default-dev, librust-interpolate-name-0.2+default-dev, librust-nom-7+default-dev, librust-pretty-assertions-1+default-dev, librust-quickcheck-1+default-dev, librust-rand-0.8+default-dev, librust-rand-chacha-0.3+default-dev, librust-semver-1+default-dev
Build-Depends: debhelper (>= 12), dh-cargo (>= 25), cargo:native, rustc:native (>= 1.70.0), libstd-rust-dev, librust-arg-enum-proc-macro-0.3+default-dev (>= 0.3.4-~~), librust-arrayvec-0.7+default-dev, librust-av-metrics-0.9-dev (>= 0.9.1-~~), librust-av1-grain-0.2+default-dev (>= 0.2.2-~~), librust-bitstream-io-2+default-dev, librust-cc-1+default-dev, librust-cc-1+parallel-dev, librust-cfg-if-1+default-dev, librust-clap-4+color-dev (>= 4.4.11-~~), librust-clap-4+derive-dev (>= 4.4.11-~~), librust-clap-4+std-dev (>= 4.4.11-~~), librust-clap-4+wrap-help-dev (>= 4.4.11-~~), librust-clap-complete-4+default-dev (>= 4.4.5-~~), librust-console-0.15+default-dev, librust-fern-0.6+default-dev, librust-itertools-0+default-dev (>= 0.10-~~), librust-ivf-0.1+default-dev (>= 0.1.3), librust-libc-0.2+default-dev, librust-log-0.4+default-dev, librust-nasm-rs-0.2+default-dev, librust-nasm-rs-0.2+parallel-dev, librust-new-debug-unreachable-1+default-dev (>= 1.0.4-~~), librust-nom-7+default-dev (>= 7.1.3-~~), librust-noop-proc-macro-0.3+default-dev, librust-num-derive-0.3+default-dev, librust-num-traits-0.2+default-dev, librust-once-cell-1+default-dev (>= 1.19.0-~~), librust-paste-1+default-dev, librust-rayon-1+default-dev, librust-scan-fmt-0.2-dev (>= 0.2.6-~~), librust-signal-hook-0.3+default-dev, librust-simd-helpers-0.1+default-dev, librust-system-deps-6+default-dev, librust-thiserror-1+default-dev, librust-v-frame-0.3+default-dev (>= 0.3.7-~~), librust-y4m-0.8+default-dev, cargo-c:native, librust-aom-sys-0.3-dev, librust-assert-cmd-2-dev, librust-dav1d-sys-0.7-dev, librust-interpolate-name-0.2-dev, librust-ivf-0.1-dev (>= 0.1.3), librust-pretty-assertions-1-dev, librust-quickcheck-1-dev, librust-quickcheck-macros-1-dev, librust-serde-1+default-dev, librust-serde-1+derive-dev, librust-serde-big-array-0.5+default-dev (>= 0.5.1-~~)
Package-List:
 librav1e-dev deb libdevel optional arch=any
 librav1e0 deb libs optional arch=any
 librust-rav1e-dev deb rust optional arch=any
 rav1e deb video optional arch=any
Checksums-Sha1:
 db5bbba29eb6c8d49fb2d468bbbe51102f9f866c 1472522 rust-rav1e_0.7.1.orig.tar.gz
 f7026e3b8e454f239a5eadb8ea36901405fb0ffd 18072 rust-rav1e_0.7.1-2.debian.tar.xz
Checksums-Sha256:
 cd87ce80a7665b1cce111f8a16c1f3929f6547ce91ade6addf4ec86a8dda5ce9 1472522 rust-rav1e_0.7.1.orig.tar.gz
 ee33da5ca9e6d603e5d416e5668d50aff18b6be65bfe25027f14c98c212b435b 18072 rust-rav1e_0.7.1-2.debian.tar.xz
Files:
 f48a7946361f41a1c5e5ff26a6abcf3b 1472522 rust-rav1e_0.7.1.orig.tar.gz
 f3891e99954e4940c6a385f588d89612 18072 rust-rav1e_0.7.1-2.debian.tar.xz

-----BEGIN PGP SIGNATURE-----

iQJIBAEBCAAyFiEEU0DQATYMplbjSX63DEjqKnqP/XsFAmXQZMUUHHBsdWd3YXNo
QGRlYmlhbi5vcmcACgkQDEjqKnqP/Xt3Zw//XEbYve4HyxoPM6gxGRoGoiQimYx1
41qGCIVeXbgb8KegGDllwC69LOQXD7NANqaDCkavSMb+lc9jcu8UDlYYROtsi7S6
pp7CqHv2ROM6/2r9kqKjs3C9UnwjDBcGWitcqXqtmTe7DARtEBLYu39O50JZGQKl
cXoLI15Rvonl4sUEURoeK99OdvlTkIWzIuAUQedLskunqLI3IVrt0IMtexlrZ2fY
QrMXoBHQ4k5W8afqMYuS5nUWDLNa33cbKPB3X3IHC6xfaQQqT/s1hCUQwkMwbx62
LqflGsumFFxBaPOB5UeukxwemGPHKLfejzhgP4Gye7R8qgUyDY5xsNfXl9CiJTp2
AKv6n/W6GjeRGPMJ8gEd3Kcx+CvSRwkyHnCjhKovBajnHdVNuK5YsJKHYzk1ER4E
OLjSX2UUiHZh26qrWWnFs48PZ2gOudZecEKJKUrewn/nH/M2FmZJTkzrS37eJUtS
L2mVzeTOKxK+50ykOHPfj1aG51TuYCRcZ1QUlZFXL5owRX4ugrx70J2c2ugZm+d4
FCht6ep/m3kS3BLbQMzNOYKkOSJ3zciZIuGBUzgVSeKs1ExRt849yKL8NW8nFmLO
yVxSg+8jG3jyz+01YC0Jr5UjB2JMoWAzEcYtn4U1gJQhgBwLDUsbex9Jdie7RK/j
Y1dsmYvqKmqyNX0=
=13VF
-----END PGP SIGNATURE-----
