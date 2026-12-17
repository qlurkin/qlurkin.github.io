Welcome to WebTerm!
===================

You are talking to a "shell": a program that reads the commands you type and
runs them. The text before the $ sign is the prompt; it tells you who you are
(student), the name of the computer (webterm) and where you are (~ is your
home directory, /home/student).

1. Moving around the file system
   pwd               print the directory you are in
   ls                list the files in this directory
   ls -l             same, with details (permissions, size, date)
   cd data           go into the "data" directory
   cd ..             go back up one level
   cd                go back home
   tree /            see the whole file system

2. Looking at files
   cat poem.txt      print a file
   head -n 3 poem.txt
   wc poem.txt       count its lines, words and characters
   grep sun poem.txt find the lines containing "sun"

3. Creating files
   mkdir projects    make a directory
   touch notes.txt   make an empty file
   nano notes.txt    edit it (Ctrl+S saves, Ctrl+X quits)
   echo hello > greeting.txt     the output of echo goes into a file
   cp, mv, rm        copy, move/rename, remove

4. Programs are files too
   ls /bin           every command is a file in /bin
   which ls          where is the program called "ls"?
   cat /bin/pwd      programs here are written in JavaScript...
   xxd /bin/hello    ...or are WebAssembly binaries
   env               see the environment variables; look at PATH
   echo $PATH        the directories where the shell looks for programs

5. Python
   python hello.py   run a Python program
   python greet.py   a program that asks a question
   python            the interactive interpreter (Ctrl+D to quit)
   nano hello.py     change the program, then run it again!

6. Make your own command
   mkdir ~/bin
   nano ~/bin/hi            write:  #!/bin/python
                                    print("hi!")
   chmod +x ~/bin/hi        allow it to be executed
   export PATH=$PATH:~/bin  tell the shell to look in ~/bin too
   hi

7. Make it yours
   colorscheme              list the color schemes
   colorscheme dracula      change the colors
   nano ~/.config/webterm.toml   change the colors, font and prompt
   ls /etc/colorschemes     every color scheme is a small text file
   chuser ada               change your user name (and your home directory)

Tips: Tab completes names, the Up arrow recalls previous commands,
Ctrl+C stops a running program.

Broke something? "resetfs" restores the files, "factory-reset" restores
everything. These two commands are protected: they cannot be deleted or
changed. If PATH is broken, type their full name: /bin/factory-reset
