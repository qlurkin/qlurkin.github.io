This directory, /var, comes from the "var" folder of the web server.

It is "mounted": the files are downloaded each time the page is opened, so the
teacher can add or change files there without changing anything else. It is
read-only: you can read these files, copy them, and run the programs, but not
change them. To work on a file, copy it to your home directory first:

    cp /var/examples/fizzbuzz.py ~
