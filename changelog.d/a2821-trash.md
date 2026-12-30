Fixed
Deleting a Gmail conversation in Bento no longer fails and puts it back. Gmail had moved it to Trash, but Bento's check afterwards used a search that leaves Trash and Spam out, so it saw nothing and undid the delete in Bento.
