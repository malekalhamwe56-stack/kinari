`exif-gps.jpg` is a synthetic 640x480 checkerboard with EXIF metadata a phone would write (GPS position for Amsterdam,
camera make, and an `ImageDescription` containing "Jane Doe home address"). It is used to prove the server strips
metadata from uploaded photos. Regenerate with Pillow + piexif if needed (see test/onboarding.test.ts for what is asserted).
